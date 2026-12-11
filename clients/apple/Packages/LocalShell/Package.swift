// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "LocalShell",
    platforms: [.iOS(.v26), .macOS(.v26)],
    products: [.library(name: "LocalShell", targets: ["LocalShell"])],
    dependencies: [.package(path: "../SessionKit")],
    targets: [
        .target(name: "LocalShell", dependencies: ["SessionKit"]),
        .testTarget(name: "LocalShellTests", dependencies: ["LocalShell"]),
    ]
)
