import Foundation

// Runs Pairing.swift over standard input and output, for
// test/mac-build-assistant.test.js. Lines that start with « ! » are the clicks
// of the user: !ready <host key>, !allow, !refuse.

func sha256(_ data: Data) -> Data {
    var primes: [UInt32] = [], n: UInt32 = 2
    while primes.count < 64 { if !primes.contains(where: { n % $0 == 0 }) { primes.append(n) }; n += 1 }
    func fraction(_ value: Double) -> UInt32 { UInt32(truncatingIfNeeded: UInt64((value - value.rounded(.down)) * 4294967296)) }
    let k = primes.map { fraction(cbrt(Double($0))) }
    var h = primes.prefix(8).map { fraction(Double($0).squareRoot()) }
    var bytes = [UInt8](data)
    let bits = UInt64(bytes.count) * 8
    bytes.append(0x80)
    while bytes.count % 64 != 56 { bytes.append(0) }
    for shift in stride(from: 56, through: 0, by: -8) { bytes.append(UInt8(truncatingIfNeeded: bits >> UInt64(shift))) }
    func rotate(_ x: UInt32, _ by: UInt32) -> UInt32 { x >> by | x << (32 - by) }
    for start in stride(from: 0, to: bytes.count, by: 64) {
        var w = (0..<16).map { i in (0..<4).reduce(UInt32(0)) { $0 << 8 | UInt32(bytes[start + i * 4 + $1]) } }
        for i in 16..<64 {
            let a = w[i - 15], b = w[i - 2]
            w.append(w[i - 16] &+ (rotate(a, 7) ^ rotate(a, 18) ^ a >> 3) &+ w[i - 7] &+ (rotate(b, 17) ^ rotate(b, 19) ^ b >> 10))
        }
        var v = h
        for i in 0..<64 {
            let choice = (v[4] & v[5]) ^ (~v[4] & v[6]), major = (v[0] & v[1]) ^ (v[0] & v[2]) ^ (v[1] & v[2])
            let first = v[7] &+ (rotate(v[4], 6) ^ rotate(v[4], 11) ^ rotate(v[4], 25)) &+ choice &+ k[i] &+ w[i]
            let second = (rotate(v[0], 2) ^ rotate(v[0], 13) ^ rotate(v[0], 22)) &+ major
            v = [first &+ second, v[0], v[1], v[2], v[3] &+ first, v[4], v[5], v[6]]
        }
        h = zip(h, v).map { $0 &+ $1 }
    }
    return Data(h.flatMap { word in [24, 16, 8, 0].map { UInt8(truncatingIfNeeded: word >> UInt32($0)) } })
}

@main
enum Main {
    static func main() {
        let nonce = Data((0..<32).map { _ in UInt8.random(in: 0...255) })
        let pairing = Pairing(keysFile: URL(fileURLWithPath: CommandLine.arguments[1]), nonce: nonce, sha256: sha256)
        pairing.send = { message in
            FileHandle.standardOutput.write(try! JSONSerialization.data(withJSONObject: message) + Data([10]))
        }
        pairing.changed = { FileHandle.standardError.write(Data("\(pairing.step) \(pairing.pcName)|\(pairing.code)\n".utf8)) }
        while let line = readLine() {
            if line.hasPrefix("!ready ") { pairing.ready(MacIdentity(name: "MacBook é", host: "MacBook.local", user: "marie", hostKey: String(line.dropFirst(7)))) }
            else if line == "!allow" { pairing.decide(true) }
            else if line == "!refuse" { pairing.decide(false) }
            else { pairing.receive(Data(line.utf8)) }
        }
    }
}
