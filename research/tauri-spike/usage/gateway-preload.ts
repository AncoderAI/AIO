import { dirname } from 'node:path'
import { observeGateway } from './gateway'

const config = process.argv.indexOf('--config')
if (process.argv[2] === 'gateway' && config > 0 && process.argv[config + 1]) {
  observeGateway(dirname(process.argv[config + 1]))
}
