import Foundation
import SessionKit
import Testing

@testable import SSHKit

@Test func discoverLinuxAndBusyBoxAndBSDPorts() {
    let output = """
        State Recv-Q Send-Q Local Address:Port Peer Address:Port
        LISTEN 0 4096 [::1]:22 [::]:*
        LISTEN 0 128 0.0.0.0:8000 0.0.0.0:*
        tcp        0      0 127.0.0.1:5037    0.0.0.0:*  LISTEN
        tcp6       0      0 :::22             :::*       LISTEN
        tcp4       0      0  *.443            *.*        LISTEN
        tcp        0      0 127.0.0.1:1       127.0.0.1:50000 ESTABLISHED
        LISTEN 0 30 *:99999 *:*
        """
    #expect(SSHPortDiscovery.parse(output) == [22, 443, 5037, 8000])
    #expect(
        SSHTunnels.launchCommand("echo 'ok'")
            == "nohup sh -c 'echo '\\''ok'\\''' </dev/null >'/tmp/thyra-vscode.log' 2>&1 &")
}

@Test func terminalOutputFinishesOnce() async {
    let (stream, sink) = SessionOutput.make()
    sink.emit(.output(Data([27])))
    sink.finish(code: 3, reason: nil)
    sink.emit(.bell)
    sink.finish(code: nil, reason: "closed")
    var events: [SessionEvent] = []
    for await event in stream { events.append(event) }
    #expect(events == [.output(Data([27])), .exited(code: 3, reason: nil)])
    #expect(
        TerminalSize(columns: -4, rows: .max, pixelWidth: -1).wireSize
            == TerminalSize(columns: 1, rows: Int(UInt32.max), pixelWidth: 0))
}
