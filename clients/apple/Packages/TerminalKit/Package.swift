// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "TerminalKit",
    platforms: [.iOS(.v26), .macOS(.v26)],
    products: [.library(name: "TerminalKit", targets: ["TerminalKit"])],
    dependencies: [
        .package(path: "../SessionKit"),
        .package(url: "https://github.com/migueldeicaza/SwiftTerm.git", from: "1.99.6"),
    ],
    targets: [
        .target(name: "TerminalKit", dependencies: ["SessionKit", "SwiftTerm"], resources: [.process("Fonts")]),
        .testTarget(name: "TerminalKitTests", dependencies: ["TerminalKit", "SessionKit", "SwiftTerm"]),
    ]
)
