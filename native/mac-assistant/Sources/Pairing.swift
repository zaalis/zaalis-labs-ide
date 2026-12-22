import Foundation

// What the assistant says to the PC, without any window or network code: this
// file also compiles on Linux, where the tests run it against the PC's side
// (src/mac-build/pairing.js).
//
// One JSON object per line. The PC first sends only a digest of its number and
// key, then learns this Mac's number, then reveals its own: nobody in the
// middle can choose numbers that would give the same six digits on both sides.
//
//   PC  → hello  { name, commit }
//   Mac → wait   { reason: "remote_login" }          (while it is off)
//   Mac → mac    { name, host, user, port, hostKey, nonce }
//   PC  → reveal { nonce, key }
//   Mac → done | refused | error { code }            (after the user's click)

struct MacIdentity {
    var name: String, host: String, user: String, hostKey: String
    var port: Int = 22
}

final class Pairing {
    enum Step { case hello, login, reveal, decision, over }
    static let lineLimit = 4096

    private(set) var step = Step.hello
    private(set) var pcName = ""
    private(set) var code = ""
    private var commit = "", key = "", nonce = ""
    private var identity: MacIdentity?
    private let sha256: (Data) -> Data
    private let keysFile: URL

    /// Lines to send to the PC.
    var send: ([String: Any]) -> Void = { _ in }
    /// The state changed: the window is drawn again.
    var changed: () -> Void = {}

    init(keysFile: URL, nonce: Data, sha256: @escaping (Data) -> Data) {
        self.keysFile = keysFile
        self.sha256 = sha256
        self.nonce = nonce.map { String(format: "%02x", $0) }.joined()
    }

    private func digest(_ text: String) -> [UInt8] { [UInt8](sha256(Data(text.utf8))) }

    func receive(_ line: Data) {
        guard line.count <= Pairing.lineLimit, let object = try? JSONSerialization.jsonObject(with: line), let message = object as? [String: Any], let type = message["type"] as? String else { return fail("bad_message") }
        switch (step, type) {
        case (.hello, "hello"):
            guard message["zaalis"] as? Int == 1 else { return fail("version") }
            guard let name = message["name"] as? String, let digest = message["commit"] as? String, isHex(digest) else { return fail("bad_message") }
            pcName = Pairing.printable(name)
            commit = digest
            step = .login
            send(["type": "wait", "reason": "remote_login"])
            changed()
        case (.reveal, "reveal"):
            guard let pcNonce = message["nonce"] as? String, let pcKey = message["key"] as? String, isHex(pcNonce), Pairing.isKey(pcKey), let mac = identity else { return fail("bad_message") }
            guard digest("zaalis-commit-1\n\(pcNonce)\n\(pcKey)").map({ String(format: "%02x", $0) }).joined() == commit else { return fail("commit") }
            key = pcKey
            let bytes = digest("zaalis-code-1\n\(pcKey)\n\(mac.hostKey)\n\(mac.user)\n\(pcNonce)\n\(nonce)")
            let number = bytes.prefix(6).reduce(UInt64(0)) { $0 << 8 | UInt64($1) } % 1_000_000
            code = String(repeating: "0", count: 6 - String(number).count) + String(number)
            step = .decision
            changed()
        default: fail("bad_message")
        }
    }

    /// « Session à distance » is on and the identity of this Mac is known.
    func ready(_ mac: MacIdentity) {
        guard step == .login else { return }
        identity = mac
        step = .reveal
        send(["type": "mac", "name": mac.name, "host": mac.host, "user": mac.user, "port": mac.port, "hostKey": mac.hostKey, "nonce": nonce])
        changed()
    }

    func decide(_ allow: Bool) {
        guard step == .decision else { return }
        guard allow else { step = .over; send(["type": "refused"]); return changed() }
        do { try Pairing.authorize(key, in: keysFile) } catch { return fail("write") }
        step = .over
        send(["type": "done"])
        changed()
    }

    func fail(_ code: String) {
        guard step != .over else { return }
        step = .over
        send(["type": "error", "code": code])
        changed()
    }

    // MARK: checks

    private func isHex(_ text: String) -> Bool { text.count == 64 && text.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) } }
    /// Only this shape reaches authorized_keys: no option, no second line.
    static func isKey(_ text: String) -> Bool {
        let parts = text.components(separatedBy: " ")
        guard parts.count == 2, parts[0] == "ssh-ed25519", parts[1].count == 68, parts[1].hasPrefix("AAAAC3NzaC1lZDI1NTE5AAAAI") else { return false }
        return parts[1].utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 65 && $0 <= 90) || ($0 >= 97 && $0 <= 122) || $0 == 43 || $0 == 47 }
    }
    /// The name chosen by the PC, without anything that could disguise it.
    static func printable(_ text: String) -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: " -_.'()"))
        let kept = String(String.UnicodeScalarView(text.unicodeScalars.filter { allowed.contains($0) }.prefix(40))).trimmingCharacters(in: .whitespaces)
        return kept.isEmpty ? "PC" : kept
    }

    /// Adds the key at the end of authorized_keys; every other line stays.
    static func authorize(_ key: String, in file: URL) throws {
        let files = FileManager.default, folder = file.deletingLastPathComponent()
        if !files.fileExists(atPath: folder.path) { try files.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]) }
        if !files.fileExists(atPath: file.path) {
            guard files.createFile(atPath: file.path, contents: nil, attributes: [.posixPermissions: 0o600]) else { throw CocoaError(.fileWriteUnknown) }
        }
        let handle = try FileHandle(forUpdating: file)
        defer { try? handle.close() }
        let before = handle.readDataToEndOfFile()
        if String(decoding: before, as: UTF8.self).split(whereSeparator: \.isNewline).contains(where: { !$0.hasPrefix("#") && $0.contains(key) }) { return }
        // `restrict`: this key opens no tunnel, no agent forwarding, no terminal.
        let line = (before.isEmpty || before.last == 10 ? "" : "\n") + "restrict \(key) zaalis\n"
        handle.seekToEndOfFile()
        handle.write(Data(line.utf8))
        try handle.synchronize()
        // sshd ignores the file when others may write to it.
        try files.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
    }
}
