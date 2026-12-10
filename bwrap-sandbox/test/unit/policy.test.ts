import { describe, expect, it } from "vitest"
import { NetworkPolicy, PolicyError, isPrivateAddressLiteral } from "../../src/policy"

const limits = {
  maxConnectionsPerSession: 10,
  maxHeaderBytes: 1024,
  idleTimeoutMs: 1000,
  dnsTimeoutMs: 1000,
  connectTimeoutMs: 1000,
  upstreamTimeoutMs: 1000,
}

describe("host normalization", () => {
  const policy = new NetworkPolicy([80, 443])

  it("lowercases, strips a trailing dot, and punycodes", () => {
    expect(policy.normalizeHost("Example.COM.")).toBe("example.com")
    expect(policy.normalizeHost("bücher.example")).toBe("xn--bcher-kva.example")
  })

  it("rejects unsafe hosts", () => {
    for (const host of ["", "a b", "a/b", "a@b", "a\\b", "a\u0000b", "-bad.example", "bad-.example"]) {
      expect(() => policy.normalizeHost(host), host).toThrow(PolicyError)
    }
  })

  it("accepts IP literals", () => {
    expect(policy.normalizeHost("127.0.0.1")).toBe("127.0.0.1")
    expect(policy.normalizeHost("::1")).toBe("::1")
  })
})

describe("host patterns", () => {
  const policy = new NetworkPolicy([80, 443])

  it("matches exact hosts", () => {
    expect(policy.matches("example.com", "example.com")).toBe(true)
    expect(policy.matches("example.com", "www.example.com")).toBe(false)
  })

  it("matches subdomains only for *.suffix", () => {
    expect(policy.matches("*.example.com", "api.example.com")).toBe(true)
    expect(policy.matches("*.example.com", "a.b.example.com")).toBe(true)
    expect(policy.matches("*.example.com", "example.com")).toBe(false)
    expect(policy.matches("*.example.com", "badexample.com")).toBe(false)
  })

  it("validates patterns", () => {
    expect(policy.validatePattern("*.Example.com")).toBe("*.example.com")
    expect(() => policy.validatePattern("*example.com")).toThrow()
    expect(() => policy.validatePattern("a*b")).toThrow()
  })
})

describe("ports", () => {
  const policy = new NetworkPolicy([80, 443])
  it("only allows configured ports", () => {
    expect(policy.allowedPort(80)).toBe(true)
    expect(policy.allowedPort(443)).toBe(true)
    expect(policy.allowedPort(8443)).toBe(false)
    expect(policy.allowedPort(0)).toBe(false)
  })
})

describe("private addresses", () => {
  it("blocks IPv4 special ranges", () => {
    for (const ip of [
      "0.0.0.0",
      "10.1.2.3",
      "100.64.0.1",
      "127.0.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "192.168.1.1",
      "198.18.0.1",
      "224.0.0.1",
      "255.255.255.255",
    ]) {
      expect(isPrivateAddressLiteral(ip), ip).toBe(true)
    }
    expect(isPrivateAddressLiteral("8.8.8.8")).toBe(false)
    expect(isPrivateAddressLiteral("93.184.216.34")).toBe(false)
  })

  it("blocks IPv6 special ranges", () => {
    for (const ip of [
      "::",
      "::1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
      "2001:db8::1",
      "64:ff9b::10.0.0.1",
    ]) {
      expect(isPrivateAddressLiteral(ip), ip).toBe(true)
    }
    expect(isPrivateAddressLiteral("2606:4700:4700::1111")).toBe(false)
  })
})

describe("resolveTarget", () => {
  const policy = new NetworkPolicy([80, 443])

  it("refuses a private literal before any lookup", async () => {
    await expect(policy.resolveTarget("169.254.169.254", 80, limits)).rejects.toMatchObject({
      kind: "private-address",
    })
  })

  it("returns a public literal", async () => {
    await expect(policy.resolveTarget("8.8.8.8", 53, limits)).resolves.toMatchObject({
      address: "8.8.8.8",
      family: 4,
      port: 53,
    })
  })
})
