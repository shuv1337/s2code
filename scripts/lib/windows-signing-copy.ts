import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

class PowerShellSigningPreparationError extends Schema.TaggedError<PowerShellSigningPreparationError>()(
  "PowerShellSigningPreparationError",
  {
    file: Schema.String,
    reason: Schema.Literals([
      "UTF-16 script has an odd byte length",
      "non-ASCII PowerShell scripts require a UTF-8 or UTF-16 BOM",
    ]),
  },
) {
  override get message() {
    return `Cannot sign ${this.file}: ${this.reason}.`;
  }
}

export function isPowerShellScript(file: string): boolean {
  return /\.(?:ps1|psm1|psd1)$/i.test(file);
}

export const prepareWindowsSigningCopy = Effect.fn("prepareWindowsSigningCopy")(function* (
  file: string,
  copy: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.copyFile(file, copy);
  if (!isPowerShellScript(file)) return;

  const bytes = Buffer.from(yield* fs.readFile(copy));
  const utf16BigEndian = bytes[0] === 0xfe && bytes[1] === 0xff;
  const utf16 = utf16BigEndian || (bytes[0] === 0xff && bytes[1] === 0xfe);
  const utf8Bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  if (utf16 && bytes.length % 2 !== 0) {
    return yield* new PowerShellSigningPreparationError({
      file,
      reason: "UTF-16 script has an odd byte length",
    });
  }
  // Without a BOM, Windows PowerShell can use ANSI while jsign uses UTF-8.
  if (!utf16 && !utf8Bom && bytes.some((byte) => byte > 0x7f)) {
    return yield* new PowerShellSigningPreparationError({
      file,
      reason: "non-ASCII PowerShell scripts require a UTF-8 or UTF-16 BOM",
    });
  }

  // jsign hashes the original line endings; Windows can reject LF scripts
  // with HashMismatch. Normalize the copy while preserving its encoding and BOM.
  if (utf16BigEndian) bytes.swap16();
  const encoding = utf16 ? "utf16le" : "latin1";
  const source = bytes.toString(encoding);
  const normalized = source.replace(/\r?\n/g, "\r\n");
  if (normalized !== source) {
    const output = Buffer.from(normalized, encoding);
    yield* fs.writeFile(copy, utf16BigEndian ? output.swap16() : output);
  }
});
