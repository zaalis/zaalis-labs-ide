import Foundation
import Network

// Waits for a PC on the local network, announced as `_zaalis-mac._tcp`. One PC
// at a time; after a refusal, the next one waits half a minute.
final class Listener {
    private var listener: NWListener?
    private var connection: NWConnection?
    private var received = Data()
    private var quietUntil = Date.distantPast
    private var checking = false
    private(set) var pairing: Pairing?
    private(set) var problem: String?
    var changed: () -> Void = {}

    func start() {
        let parameters = NWParameters.tcp
        parameters.includePeerToPeer = false
        do {
            let listener = try NWListener(using: parameters)
            listener.service = NWListener.Service(name: ThisMac.name, type: "_zaalis-mac._tcp", txtRecord: NWTXTRecord(["v": "1"]))
            listener.newConnectionHandler = { [weak self] in self?.accept($0) }
            listener.stateUpdateHandler = { [weak self] state in
                guard let self = self else { return }
                switch state {
                case .ready: self.problem = nil
                case .waiting(let error), .failed(let error):
                    self.problem = error.localizedDescription
                    if case .failed = state { listener.cancel(); DispatchQueue.main.asyncAfter(deadline: .now() + 5) { self.start() } }
                default: return
                }
                self.changed()
            }
            listener.start(queue: .main)
            self.listener = listener
        } catch {
            problem = error.localizedDescription
            changed()
        }
    }

    private func accept(_ incoming: NWConnection) {
        guard connection == nil, Date() > quietUntil else { return incoming.cancel() }
        connection = incoming
        received = Data()
        let pairing = Pairing(keysFile: ThisMac.keysFile, nonce: ThisMac.random(32), sha256: ThisMac.sha256)
        pairing.send = { [weak self] message in self?.write(message, last: pairing.step == .over) }
        pairing.changed = { [weak self] in self?.progress() }
        self.pairing = pairing
        incoming.stateUpdateHandler = { [weak self] state in
            switch state {
            case .failed, .cancelled: self?.end(incoming)
            default: break
            }
        }
        incoming.start(queue: .main)
        read(incoming)
        // An abandoned request does not keep the place.
        DispatchQueue.main.asyncAfter(deadline: .now() + 600) { [weak self] in if self?.connection === incoming { incoming.cancel() } }
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in if self?.connection === incoming, pairing.step == .hello { incoming.cancel() } }
    }

    private func read(_ incoming: NWConnection) {
        incoming.receive(minimumIncompleteLength: 1, maximumLength: Pairing.lineLimit) { [weak self] data, _, finished, error in
            guard let self = self, self.connection === incoming else { return }
            self.received.append(data ?? Data())
            while let end = self.received.firstIndex(of: 10) {
                let line = self.received.subdata(in: self.received.startIndex..<end)
                self.received = self.received.subdata(in: self.received.index(after: end)..<self.received.endIndex)
                self.pairing?.receive(line)
            }
            if self.received.count > Pairing.lineLimit { self.pairing?.fail("bad_message") }
            if finished || error != nil { incoming.cancel() } else { self.read(incoming) }
        }
    }

    private func write(_ message: [String: Any], last: Bool) {
        guard let incoming = connection, var data = try? JSONSerialization.data(withJSONObject: message) else { return }
        data.append(10)
        incoming.send(content: data, completion: .contentProcessed { _ in if last { incoming.cancel() } })
    }

    private func progress() {
        if pairing?.step == .login { checkLogin() }
        changed()
    }

    /// Goes on by itself once « Session à distance » is switched on.
    private func checkLogin() {
        guard !checking else { return }
        checking = true
        DispatchQueue.global(qos: .userInitiated).async {
            let identity = ThisMac.identity()
            DispatchQueue.main.async {
                self.checking = false
                guard let pairing = self.pairing, pairing.step == .login else { return }
                if let identity = identity { pairing.ready(identity) } else { DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.checkLogin() } }
            }
        }
    }

    func decide(_ allow: Bool) {
        if !allow { quietUntil = Date().addingTimeInterval(30) }
        pairing?.decide(allow)
    }

    private func end(_ closed: NWConnection) {
        guard connection === closed else { return }
        connection = nil
        // The PC left before the answer: nothing was added.
        if let pairing = pairing, pairing.step != .over { pairing.fail("closed") }
        changed()
    }
}
