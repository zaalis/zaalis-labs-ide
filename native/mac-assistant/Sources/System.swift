import CryptoKit
import Darwin
import Foundation
import SystemConfiguration

// What this Mac knows about itself. Everything here may take a moment: it is
// called away from the main thread.
enum ThisMac {
    static func sha256(_ data: Data) -> Data { Data(SHA256.hash(data: data)) }

    static func random(_ count: Int) -> Data {
        var generator = SystemRandomNumberGenerator()
        return Data((0..<count).map { _ in UInt8.random(in: 0...255, using: &generator) })
    }

    static var name: String { (SCDynamicStoreCopyComputerName(nil, nil) as String?) ?? "Mac" }
    static var host: String { ((SCDynamicStoreCopyLocalHostName(nil) as String?) ?? "Mac") + ".local" }
    static var keysFile: URL { FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".ssh/authorized_keys") }

    /// « Session à distance » is on when something listens on port 22.
    static func remoteLogin() -> Bool {
        let socket = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard socket >= 0 else { return false }
        defer { close(socket) }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = in_port_t(22).bigEndian
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        return withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(socket, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0 }
        }
    }

    /// The key the PC will see when it connects. Asking the service itself also
    /// makes macOS create it the first time.
    static func identity() -> MacIdentity? {
        guard remoteLogin() else { return nil }
        for line in run("/usr/bin/ssh-keyscan", ["-T", "5", "-t", "ed25519", "127.0.0.1"]).split(whereSeparator: \.isNewline) where !line.hasPrefix("#") {
            let parts = line.split(separator: " ")
            if parts.count >= 3, parts[1] == "ssh-ed25519", Pairing.isKey("\(parts[1]) \(parts[2])") {
                return MacIdentity(name: name, host: host, user: NSUserName(), hostKey: "\(parts[1]) \(parts[2])")
            }
        }
        return nil
    }

    private static func run(_ program: String, _ arguments: [String]) -> String {
        let process = Process(), pipe = Pipe()
        process.executableURL = URL(fileURLWithPath: program)
        process.arguments = arguments
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        do { try process.run() } catch { return "" }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return String(decoding: data, as: UTF8.self)
    }
}
