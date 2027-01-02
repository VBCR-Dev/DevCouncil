import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { checkContracts } from "./check-contracts.mjs";
import * as sharedContracts from "../packages/shared-contracts/index.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("check-contracts (DevCouncil)", () => {
  it("passes on the live DevCouncil repository without sibling checkouts", () => {
    const res = checkContracts(REPO_ROOT);
    assert.equal(res.ok, true, `unexpected errors: ${res.errors.join("; ")}`);
    assert.match(res.version, /^\d+\.\d+\.\d+/);
    assert.match(res.digest, /^[0-9a-f]{64}$/);
  });

  it("fails when protocols/schema-versions/v1.json drifts from packages/shared-contracts", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "dc-contracts-test-"));
    try {
      cpSync(path.join(REPO_ROOT, "packages", "shared-contracts"), path.join(tmp, "packages", "shared-contracts"), { recursive: true });
      cpSync(path.join(REPO_ROOT, "protocols", "schema-versions", "v1.json"), path.join(tmp, "protocols", "schema-versions", "v1.json"));
      const drifted = readFileSync(path.join(tmp, "protocols", "schema-versions", "v1.json"), "utf8").replace('"csr_graph_version": 2', '"csr_graph_version": 99');
      writeFileSync(path.join(tmp, "protocols", "schema-versions", "v1.json"), drifted, "utf8");

      const res = checkContracts(tmp);
      assert.equal(res.ok, false);
      assert.ok(res.errors.some((e) => e.includes("protocols/schema-versions/v1.json differs")));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("bundles release-train/v1.json with key-list references and rejects unknown keys, drift, and tampered digests", () => {
    assert.equal(typeof sharedContracts.readReleaseTrain, "function", "readReleaseTrain must be exported");
    assert.equal(typeof sharedContracts.verifyReleaseTrainManifest, "function", "verifyReleaseTrainManifest must be exported");

    const pkgDir = path.join(REPO_ROOT, "packages", "shared-contracts");
    const manifest = sharedContracts.readManifest(pkgDir);
    assert.match(manifest.files?.["release-train/v1.json"] ?? "", /^[0-9a-f]{64}$/);

    const train = sharedContracts.readReleaseTrain(pkgDir);
    for (const [repoName, cfg] of Object.entries(train.repositories)) {
      assert.equal("required_schemas" in cfg, false, `${repoName} must not duplicate required_schemas`);
      assert.ok(Array.isArray(cfg.required_schema_keys) && cfg.required_schema_keys.length > 0, `${repoName} must declare required_schema_keys`);
    }

    const liveRes = sharedContracts.verifyReleaseTrainManifest(pkgDir, {
      repoReleaseTrainPath: path.join(REPO_ROOT, "protocols", "release-train", "v1.json"),
    });
    assert.equal(liveRes.ok, true, `unexpected errors: ${liveRes.errors.join("; ")}`);

    // Unknown schema key fails closed
    const badKeyTrain = structuredClone(train);
    badKeyTrain.repositories.Manvi.required_schema_keys.push("nonexistent_schema_key");
    const badKeyRes = sharedContracts.verifyReleaseTrainManifest({
      train: badKeyTrain,
      schemaVersions: sharedContracts.readSchemaVersions(pkgDir),
    });
    assert.equal(badKeyRes.ok, false);
    assert.ok(badKeyRes.errors.some((e) => e.includes("nonexistent_schema_key")));

    // Top-level drift from schema-versions/v1.json fails closed
    const driftTopTrain = structuredClone(train);
    driftTopTrain.schemas.workbench_schema = 999;
    const driftTopRes = sharedContracts.verifyReleaseTrainManifest({
      train: driftTopTrain,
      schemaVersions: sharedContracts.readSchemaVersions(pkgDir),
    });
    assert.equal(driftTopRes.ok, false);
    assert.ok(driftTopRes.errors.some((e) => e.includes("workbench_schema")));

    // Unjustified or wrongly typed schema_overrides fails closed, while justified typed override passes
    const badOverrideTrain = structuredClone(train);
    badOverrideTrain.repositories.GitPulse.schema_overrides = {
      dc_store_schema: { value: "wrong-type", reason: "" },
    };
    const badOverrideRes = sharedContracts.verifyReleaseTrainManifest({
      train: badOverrideTrain,
      schemaVersions: sharedContracts.readSchemaVersions(pkgDir),
    });
    assert.equal(badOverrideRes.ok, false);

    const goodOverrideTrain = structuredClone(train);
    goodOverrideTrain.repositories.GitPulse.schema_overrides = {
      dc_store_schema: { value: 11, reason: "staged migration window" },
    };
    const goodOverrideRes = sharedContracts.verifyReleaseTrainManifest({
      train: goodOverrideTrain,
      schemaVersions: sharedContracts.readSchemaVersions(pkgDir),
    });
    assert.equal(goodOverrideRes.ok, true, `unexpected errors: ${goodOverrideRes.errors.join("; ")}`);
    assert.equal(goodOverrideRes.resolvedSchemas.GitPulse.dc_store_schema, 11);

    // Stale mirror copy of protocols/release-train/v1.json and tampered bundle digest fail closed
    const tmp = mkdtempSync(path.join(tmpdir(), "dc-rt-drift-test-"));
    try {
      cpSync(pkgDir, path.join(tmp, "packages", "shared-contracts"), { recursive: true });
      cpSync(path.join(REPO_ROOT, "protocols", "release-train", "v1.json"), path.join(tmp, "protocols", "release-train", "v1.json"));
      const stale = readFileSync(path.join(tmp, "protocols", "release-train", "v1.json"), "utf8").replace('"v0.2.5"', '"v0.2.99"');
      writeFileSync(path.join(tmp, "protocols", "release-train", "v1.json"), stale, "utf8");

      const mirrorRes = sharedContracts.verifyReleaseTrainManifest(path.join(tmp, "packages", "shared-contracts"), {
        repoReleaseTrainPath: path.join(tmp, "protocols", "release-train", "v1.json"),
      });
      assert.equal(mirrorRes.ok, false);
      assert.ok(mirrorRes.errors.some((e) => e.includes("differs from")));

      const manPath = path.join(tmp, "packages", "shared-contracts", "manifest.json");
      const tampered = JSON.parse(readFileSync(manPath, "utf8"));
      tampered.digest = "0".repeat(64);
      writeFileSync(manPath, `${JSON.stringify(tampered, null, 2)}\n`, "utf8");
      const tamperedRes = sharedContracts.verifyManifest(path.join(tmp, "packages", "shared-contracts"));
      assert.equal(tamperedRes.ok, false);
      assert.ok(tamperedRes.errors.some((e) => e.includes("manifest digest mismatch")));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects simulated v1.2.0 digest collisions, in-place semver mutations, and foreign-owned file edits", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "dc-governance-test-"));
    try {
      cpSync(path.join(REPO_ROOT, "packages", "shared-contracts"), path.join(tmp, "packages", "shared-contracts"), { recursive: true });
      const pkgDir = path.join(tmp, "packages", "shared-contracts");
      const manPath = path.join(pkgDir, "manifest.json");
      const pkgJsonPath = path.join(pkgDir, "package.json");

      // 1. Simulated v1.2.0 collision must fail closed
      const collided = JSON.parse(readFileSync(manPath, "utf8"));
      collided.version = "1.2.0";
      collided.digest = sharedContracts.computeManifestDigest(collided);
      writeFileSync(manPath, `${JSON.stringify(collided, null, 2)}\n`, "utf8");
      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      pkgJson.version = "1.2.0";
      writeFileSync(pkgJsonPath, `${JSON.stringify(pkgJson, null, 2)}\n`, "utf8");

      const collidedRes = checkContracts(tmp);
      assert.equal(collidedRes.ok, false);
      assert.ok(
        collidedRes.errors.some((e) => e.includes("1.2.0") && (e.includes("immutable") || e.includes("collision") || e.includes("retired"))),
        `expected v1.2.0 collision error, got: ${collidedRes.errors.join("; ")}`,
      );

      // 2. In-place mutation of a published version digest without a semver bump must fail closed
      const baseManifest = sharedContracts.readManifest(path.join(REPO_ROOT, "packages", "shared-contracts"));
      const mutated = structuredClone(baseManifest);
      mutated.files["schema-versions/v1.json"] = "b".repeat(64);
      mutated.digest = sharedContracts.computeManifestDigest(mutated);
      assert.equal(typeof sharedContracts.verifyContractGovernance, "function", "verifyContractGovernance must be exported");
      const inPlaceRes = sharedContracts.verifyContractGovernance(pkgDir, {
        repoName: "DevCouncil",
        manifest: mutated,
        packageVersion: mutated.version,
        baseManifest,
      });
      assert.equal(inPlaceRes.ok, false);
      assert.ok(
        inPlaceRes.errors.some((e) => e.includes("semver") || e.includes("immutable")),
        `expected semver immutability error, got: ${inPlaceRes.errors.join("; ")}`,
      );

      // 3. DevCouncil editing Manvi-owned serve.ops.schema.json must fail closed
      const foreignEdit = structuredClone(baseManifest);
      foreignEdit.version = "1.4.0";
      foreignEdit.files["serve.ops.schema.json"] = "c".repeat(64);
      foreignEdit.digest = sharedContracts.computeManifestDigest(foreignEdit);
      const foreignRes = sharedContracts.verifyContractGovernance(pkgDir, {
        repoName: "DevCouncil",
        manifest: foreignEdit,
        packageVersion: "1.4.0",
        baseManifest,
      });
      assert.equal(foreignRes.ok, false);
      assert.ok(
        foreignRes.errors.some((e) => e.includes("serve.ops.schema.json") && e.includes("Manvi")),
        `expected foreign ownership error, got: ${foreignRes.errors.join("; ")}`,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
