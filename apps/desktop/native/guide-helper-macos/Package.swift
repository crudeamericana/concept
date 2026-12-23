// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "yarn-guide-helper",
    platforms: [.macOS(.v13)],
    products: [
        .executable(name: "yarn-guide-helper", targets: ["yarn-guide-helper"])
    ],
    targets: [
        .executableTarget(
            name: "yarn-guide-helper",
            path: "Sources/yarn-guide-helper"
        )
    ]
)
