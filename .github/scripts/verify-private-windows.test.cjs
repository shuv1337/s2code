const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { sha256 } = require("./encrypted-windows-delivery.cjs");
const {
  peSignature,
  payloadEntries,
  findUninstaller,
  windowsVerifier,
  validateUpdateConfiguration,
} = require("./verify-private-windows.cjs");

function runPowerShell(script) {
  const encoded = Buffer.from(`$ErrorActionPreference = 'Stop'\n${script}`, "utf16le");
  const args = ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded.toString("base64")];
  const options = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };
  try {
    return execFileSync("powershell.exe", args, options).trim();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return execFileSync("pwsh", args, options).trim();
  }
}

function pe() {
  const bytes = Buffer.alloc(512);
  bytes.write("MZ");
  bytes.writeUInt32LE(64, 0x3c);
  bytes.write("PE\0\0", 64);
  bytes.writeUInt16LE(0x20b, 88);
  bytes.writeUInt32LE(400, 232);
  bytes.writeUInt32LE(16, 236);
  bytes.writeUInt32LE(16, 400);
  bytes.writeUInt16LE(0x200, 404);
  bytes.writeUInt16LE(2, 406);
  bytes.write("testcert", 408);
  return bytes;
}
test("PE inventory finds extension-independent embedded Authenticode", () => {
  assert.equal(peSignature(pe()).toString(), "testcert");
  assert.equal(peSignature(Buffer.from("plain text")), null);
});
test("unsigned, truncated, or invalid certificate entries fail closed", () => {
  for (const edit of [
    (b) => b.writeUInt32LE(0, 236),
    (b) => b.writeUInt32LE(900, 232),
    (b) => b.writeUInt16LE(1, 406),
    (b) => b.writeUInt32LE(900, 400),
  ]) {
    const bytes = pe();
    edit(bytes);
    assert.throws(() => peSignature(bytes));
  }
});
test("report inventory checks the embedded PE certificate table even for .ps1 files", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "windows-pe-inventory-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cli = path.join(root, "cli");
  fs.mkdirSync(cli);
  const file = path.join(cli, "tool.ps1");
  const unsigned = pe();
  unsigned.writeUInt32LE(0, 236);
  fs.writeFileSync(file, unsigned);
  assert.throws(() => payloadEntries(root, "cli"), /Unsigned or invalid PE certificate table/);

  fs.writeFileSync(file, pe());
  assert.deepEqual(payloadEntries(root, "cli"), [
    { area: "cli", path: "tool.ps1", file, isPe: true },
  ]);
});

test("Windows trust is authoritative and checks all payload hashes, publisher, and timestamp", () => {
  const script = windowsVerifier();
  for (const required of [
    "Get-AuthenticodeSignature",
    "Expected one unique S2Code nightly NSIS uninstaller",
    "nsis-uninstaller/$uninstallerRelative",
    "$candidate = $uninstaller[0].FullName",
    "[switch]$RunRuntimeChecks",
    "if ($RunRuntimeChecks)",
    "verify-windows-desktop-artifact.mjs",
    "smoke-cli-archive.mjs",
    "[string]$ExpectedPublisher",
    "[string]$ExpectedSourceSha",
    "$report.sourceSha -cne $ExpectedSourceSha",
    "$signature.Status -ne 'Valid'",
    "!$signature.TimeStamperCertificate",
    "Get-FileHash",
    "Execution inventory does not match actual payload",
    "sourceSha",
    "SmartScreen reputation is not guaranteed",
  ])
    assert.ok(script.includes(required), required);
  assert.doesNotMatch(
    script,
    /Start-Process|Set-AuthenticodeSignature|Import-Certificate|TrustedPublisher|Invoke-WebRequest/,
  );
});

test("Windows inventory normalizes nested paths to the slash-separated report keys", () => {
  const assignment = windowsVerifier().match(/^\s*(\$relative = .+)$/m)?.[1];
  assert.ok(assignment);
  assert.equal(
    runPowerShell(String.raw`
      $base = 'C:\temp\app'
      $file = @{ FullName = 'C:\temp\app\resources\server.asar.unpacked\native.node' }
      ${assignment}
      $relative
    `),
    "resources/server.asar.unpacked/native.node",
  );
});

test("only the two root Electron DLLs may use the upstream Microsoft publishers", () => {
  const signatureChecks = windowsVerifier().match(
    /\$signature = Get-AuthenticodeSignature -LiteralPath \$candidate\n([\s\S]+?)\n +\$validated\+\+/,
  )?.[1];
  assert.ok(signatureChecks);
  const expectedPublisher = "CN=Latitudes Technology Consulting";
  const microsoftWindows =
    "CN=Microsoft Windows, O=Microsoft Corporation, L=Redmond, S=Washington, C=US";
  const microsoftCorporation =
    "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US";
  const cases = [
    ["app", "S2Code (Nightly).exe", expectedPublisher, true],
    ["app", "d3dcompiler_47.dll", microsoftWindows, true],
    ["app", "dxil.dll", microsoftWindows, true],
    ["app", "d3dcompiler_47.dll", microsoftCorporation, true],
    ["app", "dxil.dll", microsoftCorporation, true],
    ["app", "S2Code (Nightly).exe", "CN=Other Publisher", false],
    ["app", "S2Code (Nightly).exe", microsoftWindows, false],
    ["app", "other.dll", microsoftCorporation, false],
    ["app", "resources/dxil.dll", microsoftWindows, false],
    ["cli", "dxil.dll", microsoftWindows, false],
    ["a\u00adpp", "dxil.dll", microsoftWindows, false],
    ["app", "DXIL.dll", microsoftWindows, false],
    ["app", "d\u00adxil.dll", microsoftWindows, false],
    ["app", "dxil.dll", "CN=Microsoft Windows", false],
    ["app", "dxil.dll", microsoftWindows.replace("Microsoft", "Micro\u00adsoft"), false],
    ["app", "dxil.dll", microsoftCorporation.replace("Microsoft", "Micro\u00adsoft"), false],
    [
      "app",
      "S2Code (Nightly).exe",
      expectedPublisher.replace("Latitudes", "Lati\u00adtudes"),
      false,
    ],
  ];
  const observed = runPowerShell(`
    $ExpectedPublisher = '${expectedPublisher}'
    $cases = '${JSON.stringify(cases)}' | ConvertFrom-Json
    foreach ($case in $cases) {
      $item = @{ area = $case[0]; path = $case[1] }
      $signature = @{
        Status = 'Valid'
        SignerCertificate = @{ Subject = $case[2] }
        TimeStamperCertificate = $true
      }
      try {
        ${signatureChecks}
        'accepted'
      } catch {
        if ($_.Exception.Message -cne "Unexpected publisher: $($item.path)") { throw }
        'rejected'
      }
    }
  `).split(/\r?\n/);
  assert.deepEqual(
    observed,
    cases.map(([, , , accepted]) => (accepted ? "accepted" : "rejected")),
  );
});

test("payload scripts are inventoried and must pass Windows Authenticode", async (t) => {
  const script = windowsVerifier();
  const verifyPayload = script.slice(
    script.indexOf("  $observed = "),
    script.indexOf("  if ($RunRuntimeChecks) {"),
  );
  const expectedPublisher = "CN=Latitudes Technology Consulting";
  const scriptPath = "scripts/setup.PS1";
  for (const [area, status, subject, expectedOutcome] of [
    ["app", "NotSigned", "", "Invalid Authenticode status for scripts/setup.PS1: NotSigned"],
    ["cli", "Valid", "CN=Other Publisher", "Unexpected publisher: scripts/setup.PS1"],
    ["cli", "Valid", expectedPublisher, "accepted"],
  ]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "windows-payload-test-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const files = [
      ["installer", "setup.exe"],
      ["nsis-uninstaller", "uninstall.exe"],
      ["app", "resources/server.asar.unpacked/native.node"],
      ["app", "dxil.dll"],
      ["cli", "t3.ps1"],
      [area, scriptPath],
    ];
    const report = { files: [] };
    for (const [area, relative] of files) {
      const file = path.join(root, area, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, relative === scriptPath ? "# fixture PowerShell payload" : pe());
      report.files.push({ area, path: relative, sha256: await sha256(file) });
    }
    const updateFile = path.join(root, "app/resources/app-update.yml");
    fs.writeFileSync(updateFile, "provider: github\n");
    report.updateConfiguration = { sha256: await sha256(updateFile) };

    const outcome = runPowerShell(`
      $temp = '${root.replaceAll("'", "''")}'
      $ExpectedPublisher = '${expectedPublisher}'
      $report = '${JSON.stringify(report)}' | ConvertFrom-Json
      $installer = @(Get-Item -LiteralPath (Join-Path $temp 'installer/setup.exe'))
      $uninstaller = @(Get-Item -LiteralPath (Join-Path $temp 'nsis-uninstaller/uninstall.exe'))
      $uninstallerRelative = $uninstaller[0].Name
      function Get-AuthenticodeSignature($LiteralPath) {
        $result = @{
          Status = 'Valid'
          SignerCertificate = @{ Subject = $ExpectedPublisher }
          TimeStamperCertificate = $true
        }
        if ([IO.Path]::GetFileName($LiteralPath) -ceq 'setup.PS1') {
          $result.Status = '${status}'
          $result.SignerCertificate.Subject = '${subject}'
        }
        return $result
      }
      try {
        ${verifyPayload}
        'accepted'
      } catch { $_.Exception.Message }
    `);
    assert.equal(outcome, expectedOutcome);
    assert.ok(payloadEntries(root, area).some((entry) => entry.path === scriptPath && !entry.isPe));
  }
});

test("updater configuration pins actual product repository and publisher", () => {
  const publisher = "CN=Latitudes Technology Consulting";
  const valid = {
    provider: "github",
    owner: "shuv1337",
    repo: "s2code",
    publisherName: [publisher],
  };
  assert.equal(validateUpdateConfiguration(valid, publisher).repo, "s2code");
  for (const bad of [
    { repo: "windows-ci" },
    { owner: "attacker" },
    { publisherName: ["other"] },
    { url: "https://example.com" },
  ])
    assert.throws(() => validateUpdateConfiguration({ ...valid, ...bad }, publisher));
});

test("NSIS uninstaller outside app archive is required uniquely and bound to the nightly product", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nsis-uninstaller-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plugin = path.join(root, "$PLUGINSDIR");
  fs.mkdirSync(plugin);
  fs.writeFileSync(path.join(plugin, "System.dll"), "NSIS helper, not installed app");
  assert.throws(() => findUninstaller(root), /unique/);
  const uninstaller = path.join(root, "Uninstall S2Code (Nightly).exe");
  fs.writeFileSync(uninstaller, pe());
  assert.equal(findUninstaller(root), uninstaller);
  assert.ok(peSignature(fs.readFileSync(findUninstaller(root))));
  const duplicate = path.join(plugin, path.basename(uninstaller));
  fs.copyFileSync(uninstaller, duplicate);
  assert.throws(() => findUninstaller(root), /unique/);
  fs.unlinkSync(duplicate);
  fs.renameSync(uninstaller, path.join(root, "Uninstall Other Product.exe"));
  assert.throws(() => findUninstaller(root), /unique/);
});
