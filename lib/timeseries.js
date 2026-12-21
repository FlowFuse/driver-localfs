/**
 * Time-series databases for local development.
 *
 * localfs runs no containers, so it does not manage QuestDB servers. Every team's database
 * uses one server the developer runs, set in `driver.options.timeseries`. There is no
 * isolation between teams: they all share the server and its login.
 */

const DEFAULTS = {
    protocol: 'ws',
    host: 'localhost',
    port: 9000,
    username: 'admin',
    password: 'quest'
}
const CHECK_TIMEOUT = 5000

function settings (options) {
    return { ...DEFAULTS, ...options }
}

function execUrl ({ protocol, host, port }) {
    const scheme = protocol === 'wss' ? 'https' : 'http'
    return `${scheme}://${host}:${port}/exec?query=${encodeURIComponent('SELECT 1')}`
}

/**
 * Runs `SELECT 1` with the configured login, so it checks both that the server answers and
 * that the login is right
 * @returns {Promise<{state: 'running'|'stopped'|'error', status?: number}>}
 */
async function probe (config) {
    let response
    try {
        response = await fetch(execUrl(config), {
            headers: {
                Authorization: 'Basic ' + Buffer.from(`${config.username}:${config.password}`).toString('base64')
            },
            signal: AbortSignal.timeout(CHECK_TIMEOUT)
        })
    } catch (err) {
        return { state: 'stopped' }
    }
    return { state: response.ok ? 'running' : 'error', status: response.status }
}

/**
 * @returns {Promise<'running'|'stopped'|'error'>}
 */
async function check (config) {
    const { state } = await probe(config)
    return state
}

async function ensureRunning (config) {
    const { state, status } = await probe(config)
    const server = `The time-series server at ${config.host}:${config.port}`
    if (state === 'stopped') {
        throw new Error(`${server} does not answer`)
    }
    if (state === 'error') {
        // Any other status comes from a wrong port, a proxy or a server fault, not the login
        if (status === 401 || status === 403) {
            throw new Error(`${server} rejected the configured login`)
        }
        throw new Error(`${server} answered with HTTP ${status}`)
    }
}

/**
 * The time-series methods of the driver
 * @param {Object} options `driver.options.timeseries`
 * @param {Object} app the forge application
 */
function createApi (options, app) {
    const config = settings(options)
    const login = () => ({ username: config.username, password: config.password })

    return {
        createTimeseriesDatabase: async () => {
            await ensureRunning(config)
            // The forge saves this login in place of the generated one
            return {
                endpoints: {
                    external: { protocol: config.protocol, host: config.host, port: config.port }
                },
                credentials: login()
            }
        },

        // The server is shared and run by the developer, so its data is left in place
        removeTimeseriesDatabase: async () => {},

        suspendTimeseriesDatabase: async () => {},

        resumeTimeseriesDatabase: async () => {
            await ensureRunning(config)
        },

        // The login comes from the config, so the team keeps it
        rotateTimeseriesCredentials: async () => {
            return login()
        },

        // Every team with a database, so the forge never tries to recreate one
        listTimeseriesDatabases: async () => {
            const databases = await app.db.models.TimeseriesDatabase.findAll({ include: [{ model: app.db.models.Team }] })
            return databases.map(database => database.Team.hashid.toLowerCase())
        },

        getTimeseriesDatabaseState: async () => {
            return check(config)
        }
    }
}

module.exports = {
    createApi
}
