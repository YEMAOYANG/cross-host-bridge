import UIKit

/// Source files are compiled into the same App target as ActivityBridge.swift.
/// A factory creates a real native screen; it must not navigate while preparing it.
@MainActor
final class ActivityNavigationAdapter: ActivityNavigationService {
    typealias PageFactory = (_ source: String?) throws -> UIViewController
    typealias ClosePreparation = () throws -> (() -> Void)

    private weak var presenter: UIViewController?
    private let pageFactories: [ActivityPage: PageFactory]
    private let closePreparation: ClosePreparation?

    var supportedPages: Set<ActivityPage> { Set(pageFactories.keys) }
    var canClose: Bool { closePreparation != nil }

    init(
        presenter: UIViewController,
        pageFactories: [ActivityPage: PageFactory],
        prepareClose: ClosePreparation?
    ) {
        self.presenter = presenter
        self.pageFactories = pageFactories
        self.closePreparation = prepareClose
    }

    func prepareOpenPage(_ page: ActivityPage, source: String?) throws -> () -> Void {
        guard let factory = pageFactories[page] else {
            throw HostBridgeFailure(code: "UNSUPPORTED_METHOD", message: "当前客户端暂不支持此页面")
        }
        guard let presenter, presenter.viewIfLoaded?.window != nil,
              presenter.presentedViewController == nil,
              !presenter.isBeingDismissed else {
            throw unavailable()
        }

        // This is preparation only. Routing happens after the bridge replies to H5.
        let destination = try factory(source)
        guard destination !== presenter, destination.parent == nil,
              destination.presentingViewController == nil else {
            throw HostBridgeFailure(code: "NATIVE_ERROR", message: "无法打开此页面")
        }

        if let navigation = presenter.navigationController {
            guard navigation.topViewController === presenter,
                  navigation.transitionCoordinator == nil,
                  !(destination is UINavigationController) else {
                throw unavailable()
            }
            return { [weak presenter, weak navigation] in
                guard let presenter, let navigation,
                      presenter.viewIfLoaded?.window != nil,
                      presenter.presentedViewController == nil,
                      navigation.topViewController === presenter,
                      navigation.transitionCoordinator == nil else { return }
                navigation.pushViewController(destination, animated: true)
            }
        }

        guard presenter.transitionCoordinator == nil else { throw unavailable() }
        return { [weak presenter] in
            guard let presenter, presenter.viewIfLoaded?.window != nil,
                  presenter.presentedViewController == nil,
                  presenter.transitionCoordinator == nil,
                  !presenter.isBeingDismissed else { return }
            presenter.present(destination, animated: true)
        }
    }

    func prepareClose() throws -> () -> Void {
        guard let closePreparation else {
            throw HostBridgeFailure(code: "UNSUPPORTED_METHOD", message: "当前页面不支持关闭")
        }
        return try closePreparation()
    }

    private func unavailable() -> HostBridgeFailure {
        HostBridgeFailure(code: "NAVIGATION_IN_PROGRESS", message: "页面正在切换，请稍后再试")
    }
}
