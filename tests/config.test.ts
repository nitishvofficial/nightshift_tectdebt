import { describe, expect, it } from "vitest";
import {
  loadConfig,
  loadSonarE2ETestConfig,
  missingSonarE2ETestConfiguration,
  missingSonarScanConfiguration,
  parseSonarVerificationMode,
  validateVerificationModeConfig,
} from "../src/core/config.js";

describe("Sonar scan configuration", () => {
  it("lists missing required variable names without exposing values", () => {
    const config = loadConfig({});
    expect(missingSonarScanConfiguration(config)).toEqual([
      "SONARQUBE_PROJECT_KEY",
      "SONARQUBE_TOKEN",
      "SONARQUBE_ORGANIZATION",
    ]);
  });

  it("fails closed when dedicated SonarCloud E2E test vars are missing and never falls back to production key", () => {
    const env = {
      SONARQUBE_PROJECT_KEY: "prod_project",
      SONARQUBE_ORGANIZATION: "prod_org",
      SONARQUBE_TOKEN: "secret-token-value",
    };
    expect(missingSonarE2ETestConfiguration(env)).toEqual([
      "SONAR_E2E_TEST_PROJECT_KEY",
      "SONAR_E2E_TEST_ORGANIZATION",
      "SONAR_E2E_TEST_REPOSITORY",
    ]);
    expect(() => loadSonarE2ETestConfig(env)).toThrow(/Never falling back to SONARQUBE_PROJECT_KEY/);
    expect(() => loadSonarE2ETestConfig(env)).not.toThrow(/secret-token-value/);
  });

  it("refuses to run E2E when test project key matches production project key", () => {
    const env = {
      SONARQUBE_PROJECT_KEY: "Prod_Project",
      SONARQUBE_TOKEN: "tok",
      SONAR_E2E_TEST_PROJECT_KEY: "prod_project",
      SONAR_E2E_TEST_ORGANIZATION: "test_org",
      SONAR_E2E_TEST_REPOSITORY: "owner/repo",
    };
    expect(() => loadSonarE2ETestConfig(env)).toThrow(
      /must differ from production SONARQUBE_PROJECT_KEY/
    );
  });

  it("loads distinct dedicated SonarCloud E2E test configuration cleanly", () => {
    const cfg = loadSonarE2ETestConfig({
      SONARQUBE_URL: "https://sonarcloud.io/",
      SONARQUBE_PROJECT_KEY: "prod_project",
      SONARQUBE_TOKEN: "tok",
      SONAR_E2E_TEST_PROJECT_KEY: "test_e2e_project",
      SONAR_E2E_TEST_ORGANIZATION: "test_org",
      SONAR_E2E_TEST_REPOSITORY: "nitishvofficial/nightshift-devtrack",
    });
    expect(cfg).toEqual({
      sonarqubeUrl: "https://sonarcloud.io",
      sonarqubeToken: "tok",
      projectKey: "test_e2e_project",
      organization: "test_org",
      repository: "nitishvofficial/nightshift-devtrack",
      scannerCommand: "sonar-scanner",
    });
  });

  it("validates explicit SONAR_VERIFICATION_MODE and required metadata without silent switching", () => {
    expect(parseSonarVerificationMode(undefined)).toBe("branch");
    expect(parseSonarVerificationMode("branch")).toBe("branch");
    expect(parseSonarVerificationMode("PULL_REQUEST")).toBe("pull_request");
    expect(() => parseSonarVerificationMode("auto")).toThrow(/Invalid SONAR_VERIFICATION_MODE/);

    expect(
      validateVerificationModeConfig({
        sonarVerificationMode: "pull_request",
        sonarqubeProjectKey: "proj",
      })
    ).toEqual(["GITHUB_OWNER", "GITHUB_REPO", "GITHUB_TOKEN"]);

    expect(
      validateVerificationModeConfig({
        sonarVerificationMode: "branch",
        sonarqubeProjectKey: "proj",
      })
    ).toEqual([]);
  });
});
