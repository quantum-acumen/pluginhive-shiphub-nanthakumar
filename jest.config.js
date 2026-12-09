export default {
  testEnvironment: 'node',
  testMatch: ['<rootDir>/server/**/*.test.js'],
  transform: {},
  setupFilesAfterEnv: ['<rootDir>/server/test/setup.js'],
}
