import AppKit
import CoreServices
import ServiceManagement

// The window of the assistant: what to do, or « Autoriser ce PC ? ».

let french = (Locale.preferredLanguages.first ?? "fr").hasPrefix("fr")
func text(_ fr: String, _ en: String) -> String { french ? fr : en }

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private let listener = Listener()
    private var window: NSWindow!
    private var statusItem: NSStatusItem!
    private let titleLabel = NSTextField(labelWithString: "")
    private let bodyLabel = NSTextField(wrappingLabelWithString: "")
    private let codeLabel = NSTextField(labelWithString: "")
    private let mainButton = NSButton(title: "", target: nil, action: nil)
    private let secondButton = NSButton(title: "", target: nil, action: nil)
    private let loginBox = NSButton(checkboxWithTitle: "", target: nil, action: nil)
    private let loginNote = NSTextField(wrappingLabelWithString: "")
    private var remoteLogin = true
    private var checking = false
    private var success = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        let event = NSAppleEventManager.shared().currentAppleEvent
        let atLogin = event?.eventID == AEEventID(kAEOpenApplication) && event?.paramDescriptor(forKeyword: AEKeyword(keyAEPropData))?.enumCodeValue == OSType(keyAELaunchedAsLogInItem)
        buildMenu()
        buildWindow()
        listener.changed = { [weak self] in self?.requestChanged() }
        listener.start()
        Timer.scheduledTimer(timeInterval: 2, target: self, selector: #selector(checkLogin), userInfo: nil, repeats: true)
        checkLogin()
        draw()
        if !atLogin { show() }
    }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool { show(); return true }

    // MARK: window

    private func buildMenu() {
        let main = NSMenu(), item = NSMenuItem(), menu = NSMenu()
        menu.addItem(withTitle: text("Quitter Zaalis Assistant", "Quit Zaalis Assistant"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        item.submenu = menu
        main.addItem(item)
        NSApp.mainMenu = main
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem.button?.image = NSImage(systemSymbolName: "hammer", accessibilityDescription: "Zaalis Assistant")
        let small = NSMenu()
        small.addItem(withTitle: text("Ouvrir Zaalis Assistant", "Open Zaalis Assistant"), action: #selector(show), keyEquivalent: "").target = self
        small.addItem(withTitle: text("Quitter", "Quit"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "")
        statusItem.menu = small
    }

    private func buildWindow() {
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 480, height: 360), styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "Zaalis Assistant"
        window.isReleasedWhenClosed = false
        window.delegate = self
        titleLabel.font = .systemFont(ofSize: 20, weight: .semibold)
        bodyLabel.font = .systemFont(ofSize: 13)
        codeLabel.font = .monospacedDigitSystemFont(ofSize: 40, weight: .semibold)
        loginNote.font = .systemFont(ofSize: 11)
        loginNote.textColor = .secondaryLabelColor
        for button in [mainButton, secondButton] { button.bezelStyle = .rounded; button.target = self }
        mainButton.keyEquivalent = "\r"
        loginBox.title = text("Démarrer avec ma session", "Open at login")
        loginBox.target = self
        loginBox.action = #selector(toggleLogin)
        let buttons = NSStackView(views: [secondButton, mainButton])
        let space = NSView()
        space.setContentHuggingPriority(.init(1), for: .vertical)
        let stack = NSStackView(views: [titleLabel, bodyLabel, codeLabel, buttons, space, loginBox, loginNote])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 14
        stack.edgeInsets = NSEdgeInsets(top: 24, left: 28, bottom: 20, right: 28)
        stack.translatesAutoresizingMaskIntoConstraints = false
        let content = NSView()
        content.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor), stack.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            stack.topAnchor.constraint(equalTo: content.topAnchor), stack.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            content.widthAnchor.constraint(equalToConstant: 480), content.heightAnchor.constraint(greaterThanOrEqualToConstant: 340),
        ])
        window.contentView = content
        window.center()
    }

    @objc func show() {
        NSApp.setActivationPolicy(.regular)
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }
    // Closed, the assistant stays in the menu bar, ready for the next request.
    func windowWillClose(_ notification: Notification) {
        if listener.pairing?.step == .decision { listener.decide(false) }
        NSApp.setActivationPolicy(.accessory)
    }

    private func requestChanged() {
        if let pairing = listener.pairing {
            if pairing.step == .login || pairing.step == .decision { success = false; if !window.isVisible || pairing.step == .decision { show() } }
        }
        draw()
    }

    @objc private func checkLogin() {
        guard window.isVisible, !checking else { return }
        checking = true
        DispatchQueue.global(qos: .utility).async {
            let on = ThisMac.remoteLogin()
            DispatchQueue.main.async { self.checking = false; if on != self.remoteLogin { self.remoteLogin = on; self.draw() } }
        }
    }

    private func draw() {
        let step = listener.pairing?.step
        codeLabel.isHidden = step != .decision
        secondButton.isHidden = step != .decision
        mainButton.isHidden = false
        if step == .decision, let pairing = listener.pairing {
            titleLabel.stringValue = text("Autoriser ce PC ?", "Allow this PC?")
            bodyLabel.stringValue = text("« \(pairing.pcName) » veut compiler des projets sur ce Mac, avec votre compte \(NSUserName()).\n\nAutorisez seulement si Zaalis affiche ce même code sur le PC :", "“\(pairing.pcName)” wants to build projects on this Mac, with your account \(NSUserName()).\n\nAllow it only if Zaalis shows this same code on the PC:")
            codeLabel.stringValue = "\(pairing.code.prefix(3)) \(pairing.code.suffix(3))"
            codeLabel.setAccessibilityLabel(pairing.code.map { String($0) }.joined(separator: " "))
            set(mainButton, text("Autoriser", "Allow"), #selector(allow))
            set(secondButton, text("Refuser", "Refuse"), #selector(refuse))
        } else if !remoteLogin {
            titleLabel.stringValue = text("Activez « Session à distance »", "Turn on “Remote Login”")
            bodyLabel.stringValue = text("Zaalis en a besoin pour envoyer vos projets à ce Mac.\n\n1. Cliquez sur le bouton ci-dessous.\n2. Dans « Partage », activez « Session à distance ».\n\nSi la page ne s’ouvre pas : Réglages Système → Général → Partage. Cette fenêtre continue toute seule.", "Zaalis needs it to send your projects to this Mac.\n\n1. Click the button below.\n2. In “Sharing”, turn on “Remote Login”.\n\nIf the page does not open: System Settings → General → Sharing. This window goes on by itself.")
            set(mainButton, text("Ouvrir Partage", "Open Sharing"), #selector(openSharing))
        } else if success {
            titleLabel.stringValue = text("Ce PC est autorisé", "This PC is allowed")
            bodyLabel.stringValue = text("Terminez sur le PC. Vous pouvez fermer cette fenêtre.\n\nPour retirer l’accès : « Dissocier ce Mac » dans Zaalis, ou désactivez « Session à distance ».", "Finish on the PC. You can close this window.\n\nTo withdraw access: “Remove this Mac” in Zaalis, or turn off “Remote Login”.")
            mainButton.isHidden = true
        } else if let problem = listener.problem {
            titleLabel.stringValue = text("Le réseau local est inaccessible", "The local network cannot be reached")
            bodyLabel.stringValue = text("Vérifiez le Wi-Fi ou le câble, et l’accès de Zaalis Assistant dans Réglages Système → Confidentialité et sécurité → Réseau local.\n\n\(problem)", "Check the Wi-Fi or the cable, and the access of Zaalis Assistant in System Settings → Privacy & Security → Local Network.\n\n\(problem)")
            mainButton.isHidden = true
        } else {
            titleLabel.stringValue = text("Ce Mac est prêt", "This Mac is ready")
            bodyLabel.stringValue = text("Sur le PC : Zaalis → Paramètres → Mac de compilation → Associer un Mac, puis choisissez « \(ThisMac.name) ».", "On the PC: Zaalis → Settings → Build Mac → Add a Mac, then pick “\(ThisMac.name)”.")
            mainButton.isHidden = true
        }
        drawLoginItem()
    }
    private func set(_ button: NSButton, _ title: String, _ action: Selector) { button.title = title; button.action = action }

    // MARK: actions

    @objc private func allow() { listener.decide(true); success = listener.pairing?.step == .over; draw() }
    @objc private func refuse() { listener.decide(false); draw() }
    @objc private func openSharing() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preferences.sharing?Services_RemoteLogin") { NSWorkspace.shared.open(url) }
    }

    // MARK: open at login (macOS 13 and later, from the Applications folder)

    private var installed: Bool {
        let home = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications").path
        return Bundle.main.bundlePath.hasPrefix("/Applications/") || Bundle.main.bundlePath.hasPrefix(home + "/")
    }
    private func drawLoginItem() {
        guard #available(macOS 13.0, *) else { loginBox.isHidden = true; loginNote.isHidden = true; return }
        loginBox.isEnabled = installed
        loginBox.state = installed && SMAppService.mainApp.status == .enabled ? .on : .off
        loginNote.stringValue = installed ? text("La fenêtre s’ouvrira seule quand un PC demandera l’autorisation.", "The window will open by itself when a PC asks for approval.") : text("Pour l’activer, glissez d’abord Zaalis Assistant dans le dossier Applications.", "To use it, first drag Zaalis Assistant into the Applications folder.")
    }
    @objc private func toggleLogin() {
        guard #available(macOS 13.0, *) else { return }
        do { if loginBox.state == .on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() } } catch { NSAlert(error: error).runModal() }
        if SMAppService.mainApp.status == .requiresApproval { SMAppService.openSystemSettingsLoginItems() }
        drawLoginItem()
    }
}

@main @MainActor
enum Main {
    static func main() {
        let app = NSApplication.shared, delegate = AppDelegate()
        app.setActivationPolicy(.accessory)
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }
}
