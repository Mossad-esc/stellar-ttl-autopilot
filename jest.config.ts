import type { Config } from "jest";

const config: Config = {
  preset: "ts-jest",
  testEnvironment: "node",
  roots: ["<rootDir>/src"],
  testMatch: ["**/*.test.ts"],
  transform: {
    "^.+\\.[tj]sx?$": ["ts-jest", { tsconfig: "tsconfig.test.json" }],
  },
  // @stellar/stellar-sdk v17 pulls in ESM dependencies even via its CJS entry point.
  transformIgnorePatterns: [
    "/node_modules/(?!\\.pnpm/|uint8array-extras/|@noble/|@exodus/|@stellar/js-xdr/)",
  ],
  clearMocks: true,
  collectCoverageFrom: ["src/**/*.ts", "!src/**/*.test.ts", "!src/index.ts"],
};

export default config;
