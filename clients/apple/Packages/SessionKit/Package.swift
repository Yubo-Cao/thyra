// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "SessionKit",
    platforms: [.iOS(.v26), .macOS(.v26)],
    products: [.library(name: "SessionKit", targets: ["SessionKit"])],
    targets: [
        .target(name: "SessionKit"),
        .testTarget(name: "SessionKitTests", dependencies: ["SessionKit"]),
    ]
)
