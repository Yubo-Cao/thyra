import Foundation
import NIOCore
import SessionKit
import Testing

@testable import SSHKit

@Test func importHostAliasesAndOrderedDefaults() {
    let config = """
        user=global
        Host build alias BUILD
          HostName %h.internal
          User overridden
          Port 2202
          IdentityFile "~/My Keys/id_work"
          ProxyJump gateway
          SetEnv quoted="two words" token=a=b
          LocalForward [::1]:8001 [::1]:8000
          RemoteCommand tmux new -A -s work
        Host gateway
          HostName entry.example
        Host * !gateway
          Port 2222
          LocalForward 0 localhost:8888
          SetEnv quoted=default default=ok
        Match exec ignored
          SetEnv leaked=yes
        Host *.wild
          User wildcard
        """
    let p = SSHConfigParser.parse(config)
    #expect(p.map(\.name) == ["build", "alias", "gateway"])
    #expect(p[0].host == "build.internal" && p[1].host == "alias.internal")
    #expect(p[0].user == "global" && p[0].port == 2202)
    #expect(p[0].auth == .key(id: "id_work"))
    #expect(p[0].jumpHostID == p[2].id && p[1].jumpHostID == p[2].id)
    #expect(
        p[0].localForwards == [
            .init(localPort: 8001, remoteHost: "::1", remotePort: 8000),
            .init(localPort: 0, remoteHost: "localhost", remotePort: 8888),
        ])
    #expect(p[0].environment == ["quoted": "two words", "token": "a=b", "default": "ok"])
    #expect(p[0].startupCommand == "tmux new -A -s work")
    #expect(p[2].port == 22 && p[2].localForwards.isEmpty && p[2].environment.isEmpty)
}

@Test func importSkipsInvalidLines() {
    let parsed = SSHConfigParser.parse(
        """
        # intro
        Host *
          User defaults
        Host machine
          User = later
          IdentityFile none
          LocalForward a localhost:22
          LocalForward 33 localhost:70000
          SetEnv broken valid= a\\ b=C
          HostName "unclosed
          Port -20
          RemoteCommand none
        """)
    #expect(parsed.count == 1)
    #expect(parsed[0].user == "defaults" && parsed[0].host == "machine" && parsed[0].port == 22)
    #expect(parsed[0].auth == .automatic && parsed[0].startupCommand == nil)
    #expect(parsed[0].localForwards.isEmpty && parsed[0].environment["valid"] == "")
}

@Test func preserveCommandAndJumpChain() {
    let profiles = SSHConfigParser.parse(
        """
        Host target
          ProxyJump bastion,alice@[::1]:2222
          RemoteCommand printf '%s\\n' "$HOME/a b"
        Host bastion
          HostName entry.internal
        """)
    #expect(profiles.count == 3)
    #expect(profiles[0].startupCommand == "printf '%s\\n' \"$HOME/a b\"")
    #expect(profiles[0].jumpHostID == profiles[2].id)
    #expect(profiles[2].jumpHostID == profiles[1].id)
    #expect(profiles[2].user == "alice" && profiles[2].host == "::1" && profiles[2].port == 2222)
}

@Test func jumpUserOverrideRetainsNestedRouteAndDefaults() throws {
    let profiles = SSHConfigParser.parse(
        """
        Host target
          ProxyJump ops@bastion
        Host bastion
          ProxyJump ingress
        Host *
          IdentityFile ~/.ssh/id_work
          User default-user
        """)
    let overridden = try #require(profiles.first { $0.id == profiles[0].jumpHostID })
    let ingress = try #require(profiles.first { $0.id == overridden.jumpHostID })
    #expect(overridden.user == "ops" && overridden.host == "bastion")
    #expect(ingress.host == "ingress" && ingress.user == "default-user" && ingress.auth == .key(id: "id_work"))
}
