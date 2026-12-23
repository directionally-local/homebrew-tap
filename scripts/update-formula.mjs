import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const metadataUrl = "https://registry.npmjs.org/autopilot-ai/latest";
const metadataResponse = await fetch(metadataUrl);
if (!metadataResponse.ok) {
  throw new Error(`npm registry returned ${metadataResponse.status} for ${metadataUrl}`);
}

const metadata = await metadataResponse.json();
const version = metadata.version;
const expectedTarball = `https://registry.npmjs.org/autopilot-ai/-/autopilot-ai-${version}.tgz`;
if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version) || metadata.dist?.tarball !== expectedTarball) {
  throw new Error(`Unexpected npm metadata for autopilot-ai@${version}`);
}

const provenancePredicateType = "https://slsa.dev/provenance/v1";
const attestations = metadata.dist?.attestations;
if (
  attestations?.provenance?.predicateType !== provenancePredicateType ||
  typeof attestations.url !== "string"
) {
  throw new Error(
    `autopilot-ai@${version} has no SLSA provenance attestation; the Homebrew formula was not updated`,
  );
}

const tarballResponse = await fetch(expectedTarball);
if (!tarballResponse.ok || !tarballResponse.body) {
  throw new Error(`Could not download ${expectedTarball}: HTTP ${tarballResponse.status}`);
}

const tarballChunks = [];
for await (const chunk of tarballResponse.body) tarballChunks.push(chunk);
const tarball = Buffer.concat(tarballChunks);

const sha256 = createHash("sha256").update(tarball).digest("hex");
const sha512 = createHash("sha512").update(tarball).digest("base64");
const sha512Hex = createHash("sha512").update(tarball).digest("hex");

const attestationsResponse = await fetch(attestations.url);
if (!attestationsResponse.ok) {
  throw new Error(`Could not fetch attestations from ${attestations.url}: HTTP ${attestationsResponse.status}`);
}

const attestationsJson = await attestationsResponse.json();
const provenance = attestationsJson?.attestations?.find(
  (entry) => entry?.predicateType === provenancePredicateType,
);
if (!provenance?.bundle?.dsseEnvelope?.payload) {
  throw new Error(`autopilot-ai@${version} has no SLSA provenance attestation bundle; the Homebrew formula was not updated`);
}

let statement;
try {
  statement = JSON.parse(
    Buffer.from(provenance.bundle.dsseEnvelope.payload, "base64").toString("utf8"),
  );
} catch (error) {
  throw new Error(
    `Could not decode SLSA provenance statement for autopilot-ai@${version}: ${error instanceof Error ? error.message : String(error)}`,
  );
}

const expectedSubjectName = `pkg:npm/autopilot-ai@${version}`;
const subject = Array.isArray(statement.subject)
  ? statement.subject.find(
      (entry) =>
        entry?.name === expectedSubjectName &&
        (entry?.digest?.sha512 === sha512 || entry?.digest?.sha512 === sha512Hex),
    )
  : undefined;
if (!subject) {
  throw new Error(
    `SLSA attestation for autopilot-ai@${version} is for a different tarball; the Homebrew formula was not updated`,
  );
}

const expectedWorkflow = {
  repository: "https://github.com/directionally-local/autopilot",
  path: ".github/workflows/release-please.yml",
  ref: "refs/heads/main",
};
const workflow = statement.predicate?.buildDefinition?.externalParameters?.workflow;
if (
  !workflow ||
  typeof workflow !== "object" ||
  Array.isArray(workflow) ||
  Object.keys(workflow).length !== Object.keys(expectedWorkflow).length ||
  Object.entries(expectedWorkflow).some(([key, value]) => workflow[key] !== value)
) {
  throw new Error(
    `SLSA attestation for autopilot-ai@${version} was not produced by the expected release workflow; the Homebrew formula was not updated`,
  );
}

const bundle = provenance.bundle;
const bundleDir = await mkdtemp(join(tmpdir(), "autopilot-attestation-"));
const bundleFile = join(bundleDir, "bundle.json");
try {
  await writeFile(bundleFile, JSON.stringify(bundle));
  execFileSync(
    "npx",
    [
      "--yes",
      "@sigstore/cli@0.11.2",
      "verify",
      bundleFile,
      "--certificate-identity-uri",
      "https://github.com/directionally-local/autopilot/.github/workflows/release-please.yml@refs/heads/main",
      "--certificate-issuer",
      "https://token.actions.githubusercontent.com",
    ],
    { stdio: "inherit" },
  );
} finally {
  await rm(bundleDir, { recursive: true, force: true });
}

const formulaPath = new URL("../Formula/autopilot.rb", import.meta.url);
const formula = await readFile(formulaPath, "utf8");
const urlPattern = /^  url "https:\/\/registry\.npmjs\.org\/autopilot-ai\/-\/autopilot-ai-[^"]+\.tgz"$/m;
const shaPattern = /^  sha256 "[a-f0-9]{64}"$/m;
if (!urlPattern.test(formula) || !shaPattern.test(formula)) {
  throw new Error("Could not find exactly the expected URL and SHA-256 fields in Formula/autopilot.rb");
}

const updated = formula
  .replace(urlPattern, `  url "${expectedTarball}"`)
  .replace(shaPattern, `  sha256 "${sha256}"`);
if (updated !== formula) {
  await writeFile(formulaPath, updated);
  console.log(`Updated Homebrew formula to autopilot-ai@${version}`);
} else {
  console.log(`Homebrew formula is already current at autopilot-ai@${version}`);
}
