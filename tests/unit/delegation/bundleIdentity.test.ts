import {describe, expect, it} from "vitest";
import {buildMerkle, hashLeaf, hexToBytes, toHex32, TypeTag, verifyRedactedArtifact, type TypedScalar} from "@dogtag/standard";
import {buildDelegationCoOwnerBundle} from "@/lib/delegation/bundle";
import type {ExportedArtifactRow} from "@/lib/tags/exportFlow";

/**
 * A second owner may read the first owner's name and country, NEVER the ID document number
 * (owner's decision, 16 December 2026, order PRIV1). The bundle `GET /d/:token/status` hands a
 * new second owner hides the leaf `owner.identity.docNumber` the existing way: its hash stands
 * among `obfuscatedLeafHashes`, its value and salt are absent, and the bundle still recomputes.
 */
const DOC_KEY = "owner.identity.docNumber";
const DOC_NUMBER = "S2468135M";
const salt = (n: number) => new Uint8Array(16).fill(n);
const saltHexOf = (n: number) => ("0x" + Array.from(salt(n)).map((b) => b.toString(16).padStart(2, "0")).join("")) as `0x${string}`;

type Leaf = {keyPath: string; saltHex: string; tag: TypeTag; value: string};
const hashOf = (l: Leaf) => toHex32(hashLeaf(l.keyPath, hexToBytes(l.saltHex), {tag: l.tag, value: l.value} as TypedScalar));

const ALL_LEAVES: Leaf[] = [
  {keyPath: "credentialSubject.name", saltHex: saltHexOf(11), tag: TypeTag.String, value: "Rex"},
  {keyPath: "owner.identity.fullName", saltHex: saltHexOf(21), tag: TypeTag.String, value: "Jordan Alvarez"},
  {keyPath: "owner.identity.country", saltHex: saltHexOf(22), tag: TypeTag.String, value: "Singapore"},
  {keyPath: DOC_KEY, saltHex: saltHexOf(23), tag: TypeTag.String, value: DOC_NUMBER},
];
const reservedLeafHashes = [
  toHex32(hashLeaf("owner.address", salt(201), {tag: TypeTag.Bytes, value: new Uint8Array([1])} as TypedScalar)),
  toHex32(hashLeaf("owner.consentKey", salt(202), {tag: TypeTag.Bytes, value: new Uint8Array([2])} as TypedScalar)),
  toHex32(hashLeaf("owner.secret", salt(203), {tag: TypeTag.Bytes, value: new Uint8Array([3])} as TypedScalar)),
];
const rootOf = (leaves: Leaf[], hidden: string[] = []) =>
  toHex32(buildMerkle([...reservedLeafHashes.map((h) => BigInt(h)), ...leaves.map(hashOf).map((h) => BigInt(h)), ...hidden.map((h) => BigInt(h))]).root);

function artifact(leaves: Leaf[], obfuscatedLeafHashes: string[] = [], root = rootOf(ALL_LEAVES)): ExportedArtifactRow {
  return {
    protocolVersion: "dogtag-v2/1",
    dogTagIdDec: "42",
    dogTagIdField: "999999",
    root,
    leaves,
    obfuscatedLeafHashes,
    reservedLeafHashes,
    issuerClone: "0x5bd5048125f223100a2753a740f34d044ab493b",
    active: true,
  };
}
const CONTEXT = {delegationLeaves: Array.from({length: 16}, () => `0x${"0".repeat(64)}`), chainId: 135, petName: "Blaze", clinicName: "Test Clinic"};

describe("buildDelegationCoOwnerBundle - the first owner's ID document number never goes out", () => {
  it("hides owner.identity.docNumber: no disclosed entry, no value, no salt, its hash among the hidden hashes, still verifies", () => {
    const result = buildDelegationCoOwnerBundle(artifact(ALL_LEAVES), CONTEXT);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const b = result.bundle;
    expect(b.disclosed.map((l) => l.keyPath)).not.toContain(DOC_KEY);
    expect(JSON.stringify(b)).not.toContain(DOC_NUMBER);
    expect(JSON.stringify(b)).not.toContain(saltHexOf(23));
    expect(b.obfuscatedLeafHashes).toEqual([hashOf(ALL_LEAVES[3]!)]);
    // the leaf count is unchanged: disclosed + hidden still stand for all four leaves
    expect(b.disclosed.length + b.obfuscatedLeafHashes.length).toBe(ALL_LEAVES.length);
    expect(verifyRedactedArtifact(b)).toBe(true);
  });

  it("keeps the name and the country disclosed", () => {
    const result = buildDelegationCoOwnerBundle(artifact(ALL_LEAVES), CONTEXT);
    if (!result.ok) throw new Error("bundle");
    const byKey = Object.fromEntries(result.bundle.disclosed.map((l) => [l.keyPath, l.value]));
    expect(byKey["owner.identity.fullName"]).toBe("Jordan Alvarez");
    expect(byKey["owner.identity.country"]).toBe("Singapore");
  });

  it("a custody copy in which the number is hidden already holds its hash once, not twice", () => {
    const hidden = hashOf(ALL_LEAVES[3]!);
    const result = buildDelegationCoOwnerBundle(artifact(ALL_LEAVES.slice(0, 3), [hidden]), CONTEXT);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.bundle.obfuscatedLeafHashes).toEqual([hidden]);
  });

  it("a tag without identity leaves is the bundle it is today", () => {
    const leaves = ALL_LEAVES.slice(0, 1);
    const result = buildDelegationCoOwnerBundle(artifact(leaves, [], rootOf(leaves)), CONTEXT);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.bundle.disclosed).toHaveLength(1);
      expect(result.bundle.obfuscatedLeafHashes).toEqual([]);
    }
  });
});
