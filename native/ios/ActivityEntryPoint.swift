import UIKit

/// Entry point for host code. Pass real page factories only for implemented capabilities.
@MainActor
enum ActivityEntryPoint {
    static func open(
        from presenter: UIViewController,
        accelerator: ActivityNavigationAdapter.PageFactory? = nil,
        membership: ActivityNavigationAdapter.PageFactory? = nil,
        resourceBundle: Bundle = .main
    ) throws {
        guard presenter.viewIfLoaded?.window != nil,
              presenter.presentedViewController == nil,
              presenter.transitionCoordinator == nil else {
            throw HostBridgeFailure(code: "NAVIGATION_IN_PROGRESS", message: "页面正在切换，请稍后再试")
        }
        guard let appVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
              !appVersion.isEmpty else {
            throw HostBridgeFailure(code: "INVALID_CONFIGURATION", message: "客户端版本未配置")
        }

        var factories: [ActivityPage: ActivityNavigationAdapter.PageFactory] = [:]
        if let accelerator { factories[.accelerator] = accelerator }
        if let membership { factories[.membership] = membership }
        let controller = ActivityViewController(
            entryURL: try ActivityViewController.bundledEntryURL(in: resourceBundle),
            appVersion: appVersion,
            pageFactories: factories
        )
        if let navigation = presenter.navigationController {
            guard navigation.topViewController === presenter,
                  navigation.transitionCoordinator == nil else {
                throw HostBridgeFailure(code: "NAVIGATION_IN_PROGRESS", message: "页面正在切换，请稍后再试")
            }
            navigation.pushViewController(controller, animated: true)
        } else {
            let navigation = UINavigationController(rootViewController: controller)
            navigation.modalPresentationStyle = .fullScreen
            presenter.present(navigation, animated: true)
        }
    }
}
