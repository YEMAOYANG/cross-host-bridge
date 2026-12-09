// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "CrossHostBridge",
    platforms: [
        .iOS(.v15),
        .macOS(.v12),
    ],
    products: [
        .library(
            name: "CrossHostBridge",
            targets: ["CrossHostBridge"]
        ),
    ],
    targets: [
        .target(
            name: "CrossHostBridge",
            path: "native/ios"
        ),
    ]
)
