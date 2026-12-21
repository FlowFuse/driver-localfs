# FlowFuse LocalFS Driver

This will start/stop/monitor Node-RED instances and build separate useDirs for each instance

## Configure

In `flowforge.yml` (or `flowforge.local.yml`) the following options can be set under the `driver.options` section

```yaml
...
driver:
  type: localfs
  options:
    start_port: 12080
    privateCA: /full/path/to/chain.pem
    logPassthrough: true
```

 - `start_port` Port number to start from when creating Instances (default: 12080)
 - `privateCA` is a fully qaulified path to a pem file containing trusted CA cert chain (default: not set)
 - `logPassthrough` Have Node-RED logs printed in JSON format to container stdout (default false)

## Time-series databases

For developing the time-series feature only, every team's database can use one QuestDB server you run yourself, for example:

```
docker run -d --name questdb -p 9000:9000 -e QDB_HTTP_USER=admin -e QDB_HTTP_PASSWORD=quest questdb/questdb:10.2.0
```

Set `timeseries.enabled` and point the driver at the server in your `flowforge.local.yml` (or `flowforge.yml`):

```yaml
timeseries:
  enabled: true

driver:
  type: localfs
  options:
    timeseries:
      protocol: ws
      host: localhost
      port: 9000
      username: admin
      password: quest
```

 - `timeseries.protocol` `ws`, or `wss` for a server with TLS (default: `ws`)
 - `timeseries.host` and `timeseries.port` Address of the server's HTTP port (default: `localhost` and 9000)
 - `timeseries.username` and `timeseries.password` The server's HTTP login, given to every team (default: `admin` and `quest`)

Every team shares the server and its login, so any team's instances can read and write every table. Deleting a team's database leaves its tables on the server, and rotating the credentials keeps the configured login. This is for development only, not a supported way to run the time-series feature. Without `driver.options.timeseries` the time-series feature stays off.

## Node-RED Versions for Stacks

To install copies of different versions of Node-RED for use by Project Stacks do the following:

Assuming you wish to install Node-RED v2.2.2

- In the `var` directory create a directory called `stacks`
- In the `var/stacks` directory create a directory called `2.2.2`
- in the `var/stacks/2.2.2` directory run `npm install --prefix . node-red@2.2.2`

In the FlowFuse Admin settings create a Stack with the Node-RED version `2.2.2`
