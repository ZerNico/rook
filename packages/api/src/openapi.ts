// Local export only. No listener or instance data is needed to document the JSON API.
import { OpenApi } from 'effect/http-api'
import { RookApi } from './index'

process.stdout.write(`${JSON.stringify(OpenApi.fromApi(RookApi), null, 2)}\n`)
