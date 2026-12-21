/**
 * Local Container driver
 *
 * Handles the creation and deletion of containers to back Projects
 *
 * This driver creates Projects backed by userDirectories on the local file system
 *
 * @module localfs
 * @memberof forge.containers.drivers
 *
 */

const fs = require('fs/promises')
const FormData = require('form-data')
const { existsSync, openSync, close, readdirSync } = require('fs')
const got = require('got').extend({ retry: { limit: 0 } })
const path = require('path')
const semver = require('semver')
const childProcess = require('child_process')
const { WebSocket } = require('ws')
const timeseries = require('./lib/timeseries')

let initialPortNumber
let initialAgentPortNumber

const fileHandles = {}

let logger

/**
 * @typedef {object} accessToken
 * @property {string} [scheme] - auth scheme, e.g. 'Bearer'. Basic auth is currently rejected.
 * @property {string} [token] - the token value
 * @property {string|string[]} [scope] - token scope(s); only tokens including `ff-expert:mcp` are honoured
 *
 * @typedef {object} McpEndpointSpec - Specification for an MCP endpoint. Additional properties are allowed and will be passed back in the result (for correlation purposes).
 * @property {string} endpoint - The path of the MCP server e.g. '/mcp'. Should not contain the host/port; those are determined to agent/launcher
 * @property {object} [headers] - extra request headers to send with every MCP HTTP request
 * @property {accessToken} [accessToken] - access token; merged into `Authorization` when scoped for MCP
 */

function getNextFreePort (ports, initialPort) {
    if (initialPort === undefined) {
        initialPort = initialPortNumber
    }
    let port = initialPort
    while (ports.has(port)) {
        port++
    }
    return port
}

async function createUserDirIfNeeded (userDir) {
    if (!existsSync(userDir)) {
        logger.info(`Creating settings directory: ${userDir}`)
        await fs.mkdir(userDir)
        await fs.mkdir(path.join(userDir, 'node_modules'))
        await fs.mkdir(path.join(userDir, 'storage'))
        const packageJSON = {
            name: 'flowfuse-node-red-project',
            description: 'A FlowFuse Node-RED Instance',
            version: '0.0.1',
            private: true
        }
        await fs.writeFile(path.join(userDir, 'package.json'),
            JSON.stringify(packageJSON)
        )
    }
    // "upgrade" exiting projects
    if (!existsSync(path.join(userDir, 'storage'))) {
        await fs.mkdir(path.join(userDir, 'storage'))
    }
}

async function startProject (app, project, ProjectStack, userDir, port) {
    const env = {} // JSON.parse(JSON.stringify(process.env))

    const authTokens = await project.refreshAuthTokens()

    env.FORGE_CLIENT_ID = authTokens.clientID
    env.FORGE_CLIENT_SECRET = authTokens.clientSecret
    env.FORGE_URL = app.config.api_url
    env.FORGE_TEAM_ID = app.db.models.Team.encodeHashid(project.TeamId)
    env.FORGE_PROJECT_ID = project.id
    env.FORGE_PROJECT_TOKEN = authTokens.token
    env.FORGE_NR_SECRET = await project.getSetting('credentialSecret')
    // Inbound connections for localfs enabled by default
    env.FORGE_NR_NO_TCP_IN = false // MVP. Future iteration could present this to YML or UI
    env.FORGE_NR_NO_UDP_IN = false// MVP. Future iteration could present this to YML or UI
    if (authTokens.broker) {
        env.FORGE_BROKER_URL = authTokens.broker.url
        env.FORGE_BROKER_USERNAME = authTokens.broker.username
        env.FORGE_BROKER_PASSWORD = authTokens.broker.password
    }
    if (app.license.active()) {
        env.FORGE_LICENSE_TYPE = 'ee'
    }

    if (this._options?.logPassthrough) {
        env.FORGE_LOG_PASSTHROUGH = 'true'
    }

    if (app.config.node_path) {
        env.PATH = process.env.PATH + path.delimiter + app.config.node_path
    } else {
        env.PATH = process.env.PATH
    }

    // fully qualified path to ca.pem file
    if (app.config.driver.options?.privateCA && existsSync(app.config.driver.options?.privateCA)) {
        env.NODE_EXTRA_CA_CERTS = app.config.driver.options?.privateCA
    }

    logger.debug(`Stack info ${JSON.stringify(ProjectStack?.properties)}`)
    /*
     * ProjectStack.properties will contain the stack properties for this project
     *
     * This driver specifices two properties:
     *  - memory  : the value to apply to max-old-space-size
     *              This gets passed to the project instance via the /:projectId/settings
     *              endpoint - so this driver doesn't need to anything more with it
     *  - nodered : the version of node-red to use
     *              This driver needs to ensure the launcher is started using that
     *              version of Node-RED. We assume the admin has installed it to a well-known
     *              location using a set of instructions we provide (to be written)
     */
    if (ProjectStack?.properties.nodered) {
        env.FORGE_NR_PATH = path.resolve(app.config.home, 'var/stacks', ProjectStack.properties.nodered)
        logger.info(`Set FORGE_NR_PATH to ${env.FORGE_NR_PATH}`)
    }

    // logger.debug(`Project Environment Vars ${JSON.stringify(env)}`)

    const out = openSync(path.join(userDir, '/out.log'), 'a')
    const err = openSync(path.join(userDir, '/out.log'), 'a')

    fileHandles[project.id] = {
        out,
        err
    }

    const processOptions = {
        detached: true,
        stdio: ['ignore', out, err],
        windowsHide: true,
        env,
        cwd: userDir
    }

    // this needs work
    // const ext = process.platform === 'win32' ? '.cmd' : ''

    let execPath
    for (let i = 0; i < module.paths.length; i++) {
        // execPath = path.join(process.mainModule.paths[i], `.bin/flowforge-node-red${ext}`)
        execPath = path.join(module.paths[i], '@flowfuse/nr-launcher/index.js')
        if (existsSync(execPath)) {
            break
        }
        execPath = null
    }
    if (!execPath) {
        logger.info('Can not find flowfuse-node-red executable, no way to start projects')
        process.exit(1)
    }

    logger.debug(`exec path ${execPath}`)

    const args = [
        execPath, // new
        '-p',
        port + 1000,
        '--forgeURL',
        app.config.base_url,
        '--project',
        project.id
    // '--token',
    // options.projectToken
    ]

    // const proc = childProcess.spawn(execPath, args, processOptions)
    const proc = childProcess.spawn(process.execPath, args, processOptions)

    proc.unref()

    return proc.pid
}

function stopProject (app, project, projectSettings) {
    try {
        if (process.platform === 'win32') {
            childProcess.exec(`taskkill /pid ${projectSettings.pid} /T /F`)
        } else {
            process.kill(projectSettings.pid, 'SIGTERM')
        }
    } catch (err) {
    // probably means already stopped
    }

    if (fileHandles[project.id]) {
        close(fileHandles[project.id].out)
        close(fileHandles[project.id].err)
        delete fileHandles[project.id]
    }
}

async function getProjectList (driver) {
    // Get a list of all projects - with the absolute minimum of fields returned
    const projects = await driver._app.db.models.Project.findAll({
        attributes: [
            'id',
            'state',
            'ProjectStackId',
            'TeamId'
        ],
        include: [
            {
                model: driver._app.db.models.ProjectSettings,
                where: { key: driver._app.db.sequelize.or('port', 'path') }
            }
        ]
    })
    for (const project of projects) {
        const projectSettings = {}
        // Remap the project settings to make them accessible
        for (const ps of project.ProjectSettings) {
            projectSettings[ps.key] = ps.value
        }
        driver._usedPorts.add(projectSettings.port)
        const cachedProject = await driver._projects.get(project.id)
        if (cachedProject === undefined) {
            await driver._projects.set(project.id, {
                state: 'unknown'
            })
        }
        project._settings = projectSettings
    }
    return projects
}

async function getMQTTAgentList (driver) {
    const agents = await driver._app.db.models.BrokerCredentials.findAll({
        include: [{ model: driver._app.db.models.Team }]
    })
    const teamBrokerAgents = await driver._app.db.models.TeamBrokerAgent.findAll({
        include: [{ model: driver._app.db.models.Team }]
    })

    agents.concat(teamBrokerAgents)
    for (const agent of agents) {
        if (agent.Team && agent.settings.port) {
            driver._usedAgentPorts.add(agent.settings.port)
        }
    }

    return agents
}

async function checkExistingProjects (driver) {
    logger.debug('[localfs] Checking instance status')

    const projects = await getProjectList(driver)
    for (const project of projects) {
        const projectSettings = project._settings
        // Suspended projects don't get restarted
        if (project.state === 'suspended') {
            continue
        }

        logger.debug(`[localfs] Instance ${project.id} port ${projectSettings.port}`)

        const directory = path.join(driver._rootDir, project.id)
        await createUserDirIfNeeded(directory)

        try {
            const info = await got.get(`http://localhost:${projectSettings.port + 1000}/flowforge/info`, {
                timeout: {
                    request: 1000
                }
            }).json()
            if (project.id !== info.id) {
                // Running project doesn't match db
                logger.warn(`[localfs] Instance ${project.id} expected on port ${projectSettings.port}. Found ${info.id}`)
                // TODO should do something here...
            } else {
                await driver._projects.set(project.id, {
                    state: 'started'
                })
            }
        } catch (err) {
            logger.info(`Starting instance ${project.id} on port ${projectSettings.port}`)

            const projectStack = await project.getProjectStack()

            const pid = await startProject(driver._app, project, projectStack, projectSettings.path, projectSettings.port)
            await project.updateSetting('pid', pid)
            await driver._projects.set(project.id, {
                state: 'started'
            })
        }
    }
}

async function checkExistingMQTTAgents (driver) {
    const brokers = await getMQTTAgentList(driver)

    for (const broker of brokers) {
        if (broker.Team) {
            if (broker.state !== 'running') {
                continue
            }

            try {
                await got.get(`http://localhost:${broker.settings.port}/healthz`, {
                    timeout: {
                        request: 1000
                    }
                }).json()
            } catch (err) {
                logger.info(`Starting MQTT Agent ${broker.hashid} on port ${broker.settings.port}`)
                launchMQTTAgent(broker, driver)
            }
        }
    }
}

async function launchMQTTAgent (broker, driver) {
    const agent = broker.constructor.name === 'TeamBrokerAgent'

    logger.info(`[localfs] Starting MQTT Schema agent ${agent ? 'team-broker' : broker.hashid} for ${broker.Team.hashid}`)
    const agentSettings = broker.settings
    agentSettings.port = agentSettings.port || getNextFreePort(driver._usedAgentPorts, initialAgentPortNumber)

    const { token } = await broker.refreshAuthTokens()
    const env = {}

    env.FORGE_TEAM_TOKEN = token
    env.FORGE_URL = driver._app.config.base_url
    env.FORGE_BROKER_ID = agent ? 'team-broker' : broker.hashid
    env.FORGE_TEAM_ID = broker.Team.hashid
    env.FORGE_PORT = agentSettings.port
    if (agent) {
        env.FORGE_TIMEOUT = 24
    }

    if (driver._app.config.node_path) {
        env.PATH = process.env.PATH + path.delimiter + driver._app.config.node_path
    } else {
        env.PATH = process.env.PATH
    }

    const out = openSync(path.join(driver._rootDir, `/${agent ? 'team-broker-' + broker.Team.hashid : broker.hashid}-out.log`), 'a')
    const err = openSync(path.join(driver._rootDir, `/${agent ? 'team-broker-' + broker.Team.hashid : broker.hashid}-out.log`), 'a')

    fileHandles[broker.hashid] = {
        out,
        err
    }

    const processOptions = {
        detached: false,
        windowsHide: true,
        stdio: ['ignore', out, err],
        env,
        cwd: driver._rootDir
    }

    let execPath
    for (let i = 0; i < module.paths.length; i++) {
        execPath = path.join(module.paths[i], '@flowfuse/mqtt-schema-agent/index.js')
        if (existsSync(execPath)) {
            break
        }
        execPath = null
    }
    if (!execPath) {
        logger.info('Can not find @flowfuse/mqtt-agent-schema executable')
        process.exit(1)
    }

    const args = [
        execPath
    ]

    const proc = childProcess.spawn(process.execPath, args, processOptions)
    proc.unref()

    agentSettings.pid = proc.pid
    broker.settings = agentSettings
    await broker.save()
}

async function getStaticFileUrl (project, filePath) {
    const port = await project.getSetting('port')
    return `http://localhost:${port + 1000}/flowforge/files/_/${encodeURIComponent(filePath)}`
}

module.exports = {
    /**
     * Initialises this driver
     * @param {string} app - the Vue application
     * @param {object} options - A set of configuration options for the driver
     * @return {forge.containers.ProjectArguments}
     */
    init: async (app, options) => {
        this._app = app
        this._options = options
        const timeseriesOptions = app.config.driver.options?.timeseries
        if (timeseriesOptions) {
            // The forge enables time-series only when the driver has these methods
            Object.assign(module.exports, timeseries.createApi(timeseriesOptions, app))
        }
        this._projects = app.caches.getCache('driver-localfs-projects') // {}
        // need to clear redis as this should not be keeping state across restarts
        const _projectKeys = await this._projects.keys()
        for (const k of _projectKeys) {
            this._projects.del(k)
        }
        this._usedPorts = new Set()
        this._usedAgentPorts = new Set()
        // TODO need a better way to find this location?
        this._rootDir = path.resolve(app.config.home, 'var/projects')
        this._stackDir = path.resolve(app.config.home, 'var/stacks')

        initialPortNumber = app.config.driver.options?.start_port || 12080
        initialAgentPortNumber = app.config.driver.options?.agent_start_port || 15080

        logger = app.log

        if (!existsSync(this._rootDir)) {
            await fs.mkdir(this._rootDir)
        }

        // Ensure we have our local list of projects up to date
        await getProjectList(this)
        await getMQTTAgentList(this)
        this._initialCheckTimeout = setTimeout(() => {
            app.log.debug('[localfs] Restarting projects')
            checkExistingProjects(this)
            // TODO should check MQTT Agents
            app.log.debug('[localfs] Restarting MQTT Agents')
            checkExistingMQTTAgents(this)
        }, 1000)
        this._checkInterval = setInterval(() => {
            checkExistingProjects(this)
            // TODO should check MQTT Agents
            checkExistingMQTTAgents(this)
        }, 60000)
        return {
            stack: {
                properties: {
                    nodered: {
                        label: 'Node-RED Version',
                        description: 'This must match a version installed on the platform. See the docs for how to setup stacks locally.',
                        validate: '^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(-.*)?$',
                        invalidMessage: 'Invalid version number - expected x.y.z'
                    },
                    memory: {
                        label: 'Memory (MB)',
                        description: 'This is the point at which the runtime will start garbage collecting unused memory. Recommended minimum: 256',
                        validate: '^[1-9]\\d+$',
                        invalidMessage: 'Invalid value - must be a number'
                    }
                }
            }
        }
    },
    /**
     * Start a Project
     * @param {Project} project - the project model instance
     */
    start: async (project) => {
        // Setup project directory
        const directory = path.join(this._rootDir, project.id)
        await createUserDirIfNeeded(directory)

        // Check if the project has a port assigned already
        let port = await project.getSetting('port')

        if (port === undefined) {
            // This project has never been run, so assign a new port to it
            port = getNextFreePort(this._usedPorts)
            this._usedPorts.add(port)
        }

        await this._projects.set(project.id, {
            state: 'starting'
        })

        await project.updateSettings({
            path: directory,
            port
        })

        const baseURL = new URL(this._app.config.base_url)
        baseURL.port = port
        project.url = baseURL.href
        await project.save()

        // Kick-off the project start and return the promise to let it
        // complete asynchronously
        return startProject(this._app, project, project.ProjectStack, directory, port).then(async pid => {
            return new Promise(resolve => {
                // These is a race condition when running locally where the UI
                // creates a project then immediate reloads it. That can hit
                // a timing window where the project creation completes mid-request
                setTimeout(async () => {
                    logger.debug(`PID ${pid}, port, ${port}, directory, ${directory}`)
                    await project.updateSetting('pid', pid)
                    const cachedProject = await this._projects.get(project.id)
                    cachedProject.state = 'started'
                    await this._projects.set(project.id, cachedProject)
                    resolve()
                }, 1000)
            })
        })
    },
    /**
     * Stops a project from running, but doesn't clear its state as it could
     * get restarted and we want to preserve port number and user dir
     * @param {*} project
     */
    stop: async (project) => {
        const projectSettings = await project.getAllSettings()
        const cachedProject = await this._projects.get(project.id)
        cachedProject.state = 'suspended'
        await this._projects.set(project.id, cachedProject)
        stopProject(this._app, project, projectSettings)
    },

    /**
     * Removes a Project
     * @param {Project} project - the project model instance
     * @return {Object}
     */
    remove: async (project) => {
        const projectSettings = await project.getAllSettings()
        stopProject(this._app, project, projectSettings)

        setTimeout(async () => {
            try {
                await fs.rm(projectSettings.path, { recursive: true, force: true })
            } catch (error) {
                logger.warn(`Error removing instance files: ${projectSettings.path}`)
            }
        }, 5000)

        this._usedPorts.delete(projectSettings.port)
        await this._projects.del(project.id)
    },
    /**
    * Retrieves details of a project's container
    * @param {Project} project - the project model instance
    * @return {Object}
    */
    details: async (project) => {
        const cachedProject = await this._projects.get(project.id)
        if (cachedProject === undefined) {
            return { state: 'unknown' }
        }
        if (cachedProject.state === 'suspended') {
            // We should only poll the launcher if we think it is running.
            // Otherwise, return our cached state
            return {
                state: cachedProject.state
            }
        }
        const port = await project.getSetting('port')
        const infoURL = 'http://localhost:' + (port + 1000) + '/flowforge/info'
        try {
            const info = JSON.parse((await got.get(infoURL)).body)
            return info
        } catch (err) {
            console.error(err)
            // TODO
        }
    },
    /**
     * Returns the settings for the project
     * @param {Project} project - the project model instance
     */
    settings: async (project) => {
        const settings = {}
        if (project) {
            settings.projectID = project.id
            settings.rootDir = this._rootDir
            settings.userDir = project.id
            settings.port = await project.getSetting('port')
            settings.env = {
                NODE_PATH: path.join(this._app.config.home, 'app', 'node_modules')
            }
        }
        // settings.state is set by the core forge app before this returns to
        // the launcher

        // settings.stack is set by the core forge app

        return settings
    },

    /**
     * Starts the flows
     * @param {Project} project - the project model instance
     */
    startFlows: async (project) => {
        const cachedProject = await this._projects.get(project.id)
        if (cachedProject === undefined) {
            throw new Error('Instance cannot start flows')
        }
        const port = await project.getSetting('port')
        await got.post('http://localhost:' + (port + 1000) + '/flowforge/command', {
            json: {
                cmd: 'start'
            }
        })
    },
    /**
   * Stops the flows
   * @param {Project} project - the project model instance
   * @return {forge.Status}
   */
    stopFlows: async (project) => {
        const cachedProject = await this._projects.get(project.id)
        if (cachedProject === undefined) {
            throw new Error('Instance cannot stop flows')
        }
        const port = await project.getSetting('port')
        await got.post('http://localhost:' + (port + 1000) + '/flowforge/command', {
            json: {
                cmd: 'stop'
            }
        })
    },
    /**
   * Restarts the flows
   * @param {Project} project - the project model instance
   * @return {forge.Status}
   */
    restartFlows: async (project) => {
        const cachedProject = await this._projects.get(project.id)
        if (cachedProject === undefined) {
            throw new Error('Instance cannot restart flows')
        }
        const port = await project.getSetting('port')
        await got.post('http://localhost:' + (port + 1000) + '/flowforge/command', {
            json: {
                cmd: 'restart'
            }
        })
    },

    // #region MCP Support

    // MCP ROUTE: step 4 (hosted)
    // Called By: forge app (forge/containers/wrapper.js)
    // Calls To : launchers `command` endpoint in lib/admin.js

    /**
     * Get MCP features
     * @param {Project} project - the project model instance
     * @param {Array<string|McpEndpointSpec>} endpoints - list of MCP endpoints to query.
     *   Each entry may be a bare URL/path string, or an object `{ endpoint, headers?, accessToken? }`
     * @returns {Object} MCP features
     */
    getMCPFeatures: async (project, endpoints) => {
        const cachedProject = await this._projects.get(project.id)
        if (cachedProject === undefined) {
            throw new Error('Instance cannot get MCP features')
        }
        const port = await project.getSetting('port')
        try {
            const response = await got.post('http://localhost:' + (port + 1000) + '/flowforge/command', {
                json: {
                    cmd: 'mcp:get-features',
                    data: {
                        endpoints
                    }
                }
            }).json()
            return response
        } catch (error) {
            throw new Error(`Failed to get MCP features: ${error.message}`)
        }
    },

    /**
     * Call MCP endpoint
     * @param {Project} project - the project model instance
     * @param {string|McpEndpointSpec} endpoint - MCP endpoint to call.
     * @param {string} name - Name of the MCP tool to call
     * @param {Object} input - Arguments to pass to the MCP tool
     * @returns {Object} MCP tool result
     */
    callMCPTool: async (project, endpoint, name, input) => {
        const cachedProject = await this._projects.get(project.id)
        if (cachedProject === undefined) {
            throw new Error('Instance cannot call MCP tool')
        }

        const port = await project.getSetting('port')
        try {
            const response = await got.post('http://localhost:' + (port + 1000) + '/flowforge/command', {
                json: {
                    cmd: 'mcp:call-tool',
                    data: {
                        endpoint,
                        name,
                        input
                    }
                }
            }).json()
            return response
        } catch (error) {
            throw new Error(`Failed to call MCP tool: ${error.message}`)
        }
    },

    /**
     * Read MCP resource
     * @param {Project} project - the project model instance
     * @param {string|McpEndpointSpec} endpoint - MCP endpoint to call.
     * @param {string} uri - URI of the MCP resource to read
     * @returns {Object} MCP resource result
     */
    readMCPResource: async (project, endpoint, uri) => {
        const cachedProject = await this._projects.get(project.id)
        if (cachedProject === undefined) {
            throw new Error('Instance cannot read MCP resource')
        }
        const port = await project.getSetting('port')
        try {
            const response = await got.post('http://localhost:' + (port + 1000) + '/flowforge/command', {
                json: {
                    cmd: 'mcp:read-resource',
                    data: {
                        endpoint,
                        uri
                    }
                }
            }).json()
            return response
        } catch (error) {
            throw new Error(`Failed to read MCP resource: ${error.message}`)
        }
    },

    // #endregion MCP Support

    /**
   * Logout Node-RED instance
   * @param {Project} project - the project model instance
   * @param {string} token - the node-red token to revoke
   * @return {forge.Status}
   */
    revokeUserToken: async (project, token) => { // logout:nodered(step-3)
        const port = await project.getSetting('port')
        try {
            this._app.log.debug(`[localfs] Instance ${project.id} - logging out node-red instance`)
            await got.post('http://localhost:' + (port + 1000) + '/flowforge/command', { // logout:nodered(step-4)
                json: {
                    cmd: 'logout',
                    token
                }
            })
        } catch (error) {
            logger.error(`[localfs] Project ${project.id} - error in 'revokeUserToken': ${error.stack}`)
        }
    },

    /**
   * Get a Project's logs
   * @param {Project} project - the project model instance
   * @return {array} logs
   */
    logs: async (project) => {
        const cachedProject = await this._projects.get(project.id)
        if (cachedProject === undefined) {
            throw new Error('Cannot get instance logs')
        }
        const port = await project.getSetting('port')
        const result = await got.get('http://localhost:' + (port + 1000) + '/flowforge/logs').json()
        return result
    },
    /**
     * Shutdown driver
     */
    shutdown: async () => {
        clearTimeout(this._initialCheckTimeout)
        clearInterval(this._checkInterval)
    },
    /**
     * getDefaultStackProperties
     */
    getDefaultStackProperties: () => {
        const properties = {
            memory: 256,
            ...this._app.config.driver.options?.default_stack
        }

        // allow stack value to be passing in from config
        if (!properties.nodered) {
            const entries = readdirSync(this._stackDir, { withFileTypes: true })
            const directories = entries.filter(dir => {
                return dir.isDirectory() && semver.valid(dir.name)
            }).map(dir => dir.name)
                .sort((a, b) => {
                    if (semver.gt(a, b)) {
                        return -1
                    } else {
                        return 1
                    }
                })
            if (directories[0]) {
                properties.nodered = directories[0]
            } else {
                throw new Error(`No Stacks found in ${this._stackDir}`)
            }
        } else {
            const preconfiguredStack = path.join(this._stackDir, properties.nodered)
            if (!fs.existsSync(preconfiguredStack)) {
                throw new Error(`Stack not found: ${preconfiguredStack}`)
            }
        }
        return properties
    },

    // Static Assets API
    listFiles: async (instance, filePath) => {
        const cachedProject = await this._projects.get(instance.id)
        if (cachedProject === undefined) {
            throw new Error('Cannot access instance files')
        }
        const fileUrl = await getStaticFileUrl(instance, filePath)
        try {
            return await got.get(fileUrl).json()
        } catch (err) {
            err.statusCode = err.response?.statusCode
            throw err
        }
    },

    updateFile: async (instance, filePath, update) => {
        const cachedProject = await this._projects.get(instance.id)
        if (cachedProject === undefined) {
            throw new Error('Cannot access instance files')
        }
        const fileUrl = await getStaticFileUrl(instance, filePath)
        try {
            return await got.put(fileUrl, {
                json: update
            })
        } catch (err) {
            err.statusCode = err.response?.statusCode
            throw err
        }
    },

    deleteFile: async (instance, filePath) => {
        const cachedProject = await this._projects.get(instance.id)
        if (cachedProject === undefined) {
            throw new Error('Cannot access instance files')
        }
        const fileUrl = await getStaticFileUrl(instance, filePath)
        try {
            return await got.delete(fileUrl)
        } catch (err) {
            err.statusCode = err.response?.statusCode
            throw err
        }
    },
    createDirectory: async (instance, filePath, directoryName) => {
        const cachedProject = await this._projects.get(instance.id)
        if (cachedProject === undefined) {
            throw new Error('Cannot access instance files')
        }
        const fileUrl = await getStaticFileUrl(instance, filePath)
        try {
            return await got.post(fileUrl, {
                json: { path: directoryName }
            })
        } catch (err) {
            err.statusCode = err.response?.statusCode
            throw err
        }
    },
    uploadFile: async (instance, filePath, fileBuffer) => {
        const cachedProject = await this._projects.get(instance.id)
        if (cachedProject === undefined) {
            throw new Error('Cannot access instance files')
        }
        const form = new FormData()
        form.append('file', fileBuffer, { filename: filePath })
        const fileUrl = await getStaticFileUrl(instance, filePath)
        try {
            return await got.post(fileUrl, {
                body: form
            })
        } catch (err) {
            err.statusCode = err.response?.statusCode
            throw err
        }
    },

    // Broker Agent API
    startBrokerAgent: async (broker) => {
        await launchMQTTAgent(broker, this)
    },
    stopBrokerAgent: async (broker) => {
        const agent = broker.constructor.name === 'TeamBrokerAgent'
        const pid = broker.settings?.pid
        const port = broker.settings?.port
        logger.info(`Stopping MQTT Schema Agent ${agent ? 'team-broker' : broker.hashid} for ${broker.Team.hashid}`)
        if (pid) {
            try {
                if (process.platform === 'win32') {
                    childProcess.exec(`taskkill /pid ${pid} /T /F`)
                } else {
                    process.kill(pid, 'SIGTERM')
                }
            } catch (err) {
                // ignore for now
            }
        }

        if (fileHandles[broker.id]) {
            close(fileHandles[broker.id].out)
            close(fileHandles[broker.id].err)
            delete fileHandles[broker.id]
        }
        if (port) {
            this._usedAgentPorts.delete(port)
        }
    },
    getBrokerAgentState: async (broker) => {
        try {
            const status = await got.get(`http://localhost:${broker.settings.port}/api/v1/status`).json()
            return status
        } catch (err) {
            return { error: 'error_getting_status', message: err.toString() }
        }
    },
    sendBrokerAgentCommand: async (broker, command) => {
        if (command === 'start' || command === 'restart') {
            try {
                await got.post(`http://localhost:${broker.settings.port}/api/v1/commands/start`)
            } catch (err) {
                console.error(err)
            }
        } else if (command === 'stop') {
            try {
                await got.post(`http://localhost:${broker.settings.port}/api/v1/commands/stop`)
            } catch (err) {
                console.error(err)
            }
        }
    },
    resources: async (project) => {
        const cachedProject = await this._projects.get(project.id)
        if (cachedProject === undefined) {
            throw new Error('Cannot get instance resources')
        }
        const port = await project.getSetting('port')
        const result = await got.get('http://localhost:' + (port + 1000) + '/flowforge/resources').json()
        if (Array.isArray(result)) {
            return {
                meta: {},
                resources: result,
                count: result.length
            }
        } else {
            return result
        }
    },
    resourcesStream: async (project, socket) => {
        const cachedProject = await this._projects.get(project.id)
        if (cachedProject === undefined) {
            throw new Error('Cannot get instance resources')
        }
        const port = await project.getSetting('port')
        const url = 'ws://localhost:' + (port + 1000) + '/flowforge/resources'
        const resourceStream = new WebSocket(url, {})
        resourceStream.on('message', (data) => {
            socket.send(data)
        })
        resourceStream.on('error', (err) => {
            logger.error(`Error in resource stream: ${err}`)
            socket.close()
        })
        socket.on('close', () => {
            try {
                resourceStream.close()
            } catch (_err) {
                // ignore error
            }
        })
        return resourceStream
    }
}
