import UIKit
import WebKit

/// iOS 15+. A fresh instance owns one activity session.
/// Use push or present. For a custom container, call dispose() before removing it.
@MainActor
final class ActivityViewController: UIViewController {
    private let entryURL: URL
    private let appVersion: String
    private let pageFactories: [ActivityPage: ActivityNavigationAdapter.PageFactory]
    private var webView: WKWebView?
    private var bridge: ActivityBridge?
    private var navigationAdapter: ActivityNavigationAdapter?
    private var disposed = false
    private var leavingPermanently = false
    private let errorLabel = UILabel()
    private var modalCloseButton: UIBarButtonItem?

    init(
        entryURL: URL,
        appVersion: String,
        pageFactories: [ActivityPage: ActivityNavigationAdapter.PageFactory]
    ) {
        self.entryURL = entryURL
        self.appVersion = appVersion
        self.pageFactories = pageFactories
        super.init(nibName: nil, bundle: nil)
        title = "活动"
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("Use init(entryURL:appVersion:pageFactories:)")
    }

    /// The handoff package's web/activity folder must exist as activity in App resources.
    static func bundledEntryURL(in bundle: Bundle = .main) throws -> URL {
        guard let url = bundle.url(forResource: "index", withExtension: "html", subdirectory: "activity") else {
            throw HostBridgeFailure(code: "INVALID_CONFIGURATION", message: "活动资源缺失，请检查安装包")
        }
        return url
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        errorLabel.numberOfLines = 0
        errorLabel.textAlignment = .center
        errorLabel.textColor = .secondaryLabel
        errorLabel.translatesAutoresizingMaskIntoConstraints = false
        errorLabel.isHidden = true
        view.addSubview(errorLabel)
        NSLayoutConstraint.activate([
            errorLabel.centerYAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerYAnchor),
            errorLabel.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 24),
            errorLabel.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -24)
        ])
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        leavingPermanently = false
        configureModalCloseButton()
        // Container relationships now exist, so close capability reflects the real route.
        if !disposed && bridge == nil && webView == nil { startLoading() }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        leavingPermanently = isMovingFromParent || isBeingDismissed || parentIsBeingDismissed()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        // A pushed business page or temporary presentation is not the end of this session.
        // An interactive pop that is cancelled does not reach this terminal branch.
        if leavingPermanently { dispose() }
    }

    override func didMove(toParent parent: UIViewController?) {
        super.didMove(toParent: parent)
        if parent == nil && leavingPermanently { dispose() }
    }

    /// Call on the main actor before custom container removal. Idempotent; do not reuse afterward.
    func dispose() {
        guard !disposed else { return }
        disposed = true
        bridge?.dispose()
        bridge = nil
        navigationAdapter = nil
        webView?.stopLoading()
        webView?.removeFromSuperview()
        webView = nil
    }

    private func configureModalCloseButton() {
        guard let navigation = navigationController,
              navigation.viewControllers.first === self,
              navigation.presentingViewController != nil else {
            if let modalCloseButton, navigationItem.leftBarButtonItem === modalCloseButton {
                navigationItem.leftBarButtonItem = nil
            }
            modalCloseButton = nil
            return
        }
        if modalCloseButton == nil {
            modalCloseButton = UIBarButtonItem(
                title: "关闭", style: .plain, target: self,
                action: #selector(closeFromNavigationBar)
            )
        }
        navigationItem.leftBarButtonItem = modalCloseButton
    }

    @objc private func closeFromNavigationBar() {
        guard !disposed else { return }
        do {
            // A native button does not need an H5 reply; run the same prepared close directly.
            let close = try prepareContainerClose()
            close()
        } catch {
            guard viewIfLoaded?.window != nil, !isBeingDismissed else { return }
            let message = (error as? HostBridgeFailure)?.message ?? "暂时无法关闭活动，请稍后再试"
            if presentedViewController == nil && transitionCoordinator == nil {
                let alert = UIAlertController(title: "无法关闭活动", message: message, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: "确定", style: .default))
                present(alert, animated: true)
            } else {
                errorLabel.text = message
                errorLabel.isHidden = false
            }
        }
    }

    private func startLoading() {
        let configuration = WKWebViewConfiguration()
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.translatesAutoresizingMaskIntoConstraints = false
        view.insertSubview(webView, belowSubview: errorLabel)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor)
        ])
        self.webView = webView

        var closePreparation: ActivityNavigationAdapter.ClosePreparation?
        if canCloseFromCurrentContainer {
            closePreparation = { [weak self] in
                guard let self else {
                    throw HostBridgeFailure(code: "NATIVE_ERROR", message: "活动页已经关闭")
                }
                return try self.prepareContainerClose()
            }
        }
        let adapter = ActivityNavigationAdapter(
            presenter: self, pageFactories: pageFactories, prepareClose: closePreparation
        )
        do {
            let bridge = try ActivityBridge(
                webView: webView, entryURL: entryURL, navigation: adapter, appVersion: appVersion
            )
            navigationAdapter = adapter
            self.bridge = bridge
            errorLabel.isHidden = true
            bridge.load()
        } catch {
            webView.removeFromSuperview()
            self.webView = nil
            errorLabel.text = (error as? HostBridgeFailure)?.message ?? "活动暂时无法打开"
            errorLabel.isHidden = false
        }
    }

    private var canCloseFromCurrentContainer: Bool {
        if let navigation = navigationController,
           let index = navigation.viewControllers.firstIndex(where: { $0 === self }) {
            if index > 0 { return true }
            if navigation.presentingViewController != nil { return true }
        }
        return presentingViewController != nil
    }

    private func prepareContainerClose() throws -> () -> Void {
        guard viewIfLoaded?.window != nil, presentedViewController == nil,
              transitionCoordinator == nil, !isBeingDismissed else { throw closeUnavailable() }

        if let navigation = navigationController,
           navigation.topViewController === self,
           let index = navigation.viewControllers.firstIndex(where: { $0 === self }) {
            guard navigation.transitionCoordinator == nil else { throw closeUnavailable() }
            if index > 0 {
                return { [weak self, weak navigation] in
                    guard let self, let navigation,
                          navigation.topViewController === self,
                          navigation.transitionCoordinator == nil else { return }
                    self.dispose()
                    navigation.popViewController(animated: true)
                }
            }
            if navigation.presentingViewController != nil {
                return { [weak self, weak navigation] in
                    guard let self, let navigation,
                          navigation.topViewController === self,
                          navigation.presentingViewController != nil,
                          navigation.transitionCoordinator == nil else { return }
                    self.dispose()
                    navigation.dismiss(animated: true)
                }
            }
        }
        if presentingViewController != nil {
            return { [weak self] in
                guard let self, self.presentingViewController != nil,
                      self.presentedViewController == nil,
                      self.transitionCoordinator == nil else { return }
                self.dispose()
                self.dismiss(animated: true)
            }
        }
        throw HostBridgeFailure(code: "UNSUPPORTED_METHOD", message: "当前页面不支持关闭")
    }

    private func parentIsBeingDismissed() -> Bool {
        var controller = parent
        while let current = controller {
            if current.isBeingDismissed { return true }
            controller = current.parent
        }
        return false
    }

    private func closeUnavailable() -> HostBridgeFailure {
        HostBridgeFailure(code: "NAVIGATION_IN_PROGRESS", message: "页面正在切换，请稍后再试")
    }
}
