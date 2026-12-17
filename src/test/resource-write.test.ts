import { describe, expect, it } from "vitest";
import { spliceResourceBytes } from "../resource-write.js";

describe("resource write offsets", () => {
  const existing = Buffer.from([0xff, 0x00, 0x7f]);
  const data = Buffer.from([0x80, 0xfe]);

  it("truncates existing bytes at the requested offset", () => {
    expect(spliceResourceBytes(existing, { data, mode: "truncate", position: 1 }))
      .toEqual(Buffer.from([0xff, 0x80, 0xfe]));
    expect(spliceResourceBytes(existing, { data, mode: "truncate", position: 4 }))
      .toEqual(Buffer.from([0xff, 0x00, 0x7f, 0x80, 0xfe]));
  });

  it("inserts relative to the beginning of the file and clamps to EOF", () => {
    expect(spliceResourceBytes(existing, { data, mode: "insert", position: 1 }))
      .toEqual(Buffer.from([0xff, 0x80, 0xfe, 0x00, 0x7f]));
    expect(spliceResourceBytes(existing, { data, mode: "insert", position: 4 }))
      .toEqual(Buffer.from([0xff, 0x00, 0x7f, 0x80, 0xfe]));
  });

  it("inserts relative to the end of the file and clamps to the start", () => {
    expect(spliceResourceBytes(existing, { data, mode: "append", position: 1 }))
      .toEqual(Buffer.from([0xff, 0x00, 0x80, 0xfe, 0x7f]));
    expect(spliceResourceBytes(existing, { data, mode: "append", position: 4 }))
      .toEqual(Buffer.from([0x80, 0xfe, 0xff, 0x00, 0x7f]));
  });
});
