import { describe, expect, it } from "vitest";
import { audioContentType, audioFilename } from "./audio-mime.js";

describe("audioFilename without an extension", () => {
  it("falls back to .wav when the path ends in a bare dot", () => {
    expect(audioFilename("rec1", "/data/recordings/call.")).toBe("rec1.wav");
    expect(audioContentType("/data/recordings/call.")).toBe("application/octet-stream");
  });
});
