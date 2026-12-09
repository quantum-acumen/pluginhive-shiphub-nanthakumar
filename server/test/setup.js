import { configureLogger } from '../logger.js'

// Failure-injection tests intentionally trigger warnings and errors. Keep test
// output readable; runtime logging levels are configured independently.
configureLogger('silent')
