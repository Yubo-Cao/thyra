import Foundation
import Testing
import ThyraKit
@testable import Thyra

private func card(body: String = "", questions: [ThyraRPC.MessageQuestion]? = nil, html: String? = nil,
                  files: [ThyraRPC.MessageAttachment] = [], reply: String? = nil) -> AgentCard {
    .init(id: "c", owner_id: "local", title: "Title", body: body, format: .markdown, reply_requested: questions != nil,
          questions: questions, html: html, reply: reply, author_label: "Agent", created_at: 0, updated_at: 0,
          pinned: false, read_at: nil, archived_at: nil, attachments: files)
}
private let questions: [ThyraRPC.MessageQuestion] = [
    .init(id: "one", prompt: "One?", type: .single, options: [.init(label: "A"), .init(label: "B")], other: true),
    .init(id: "many", prompt: "Many?", type: .multiple, options: [.init(label: "X"), .init(label: "Y")]),
    .init(id: "note", prompt: "Note?", type: .text, optional: true),
]

@Test func cardAnswersMatchWhatTheServerAccepts() throws {
    var answers = CardAnswers()
    #expect(!answers.complete(questions))
    answers.toggle("A", in: questions[0])
    answers.toggle("B", in: questions[0])
    answers.toggle("Y", in: questions[1])
    answers.toggle("X", in: questions[1])
    #expect(answers.complete(questions))
    #expect(try answers.reply(to: questions) == #"{"many":["X","Y"],"one":"B"}"#)
    // Words of one's own replace a single choice, and the reverse.
    answers.write("C", in: questions[0])
    #expect(try answers.reply(to: questions) == #"{"many":["X","Y"],"one":"C"}"#)
    answers.toggle("A", in: questions[0])
    #expect(try answers.reply(to: questions) == #"{"many":["X","Y"],"one":"A"}"#)
    answers.toggle("X", in: questions[1])
    answers.toggle("Y", in: questions[1])
    #expect(!answers.complete(questions))
}

@Test func storedAnswersReadAsText() {
    let lines = CardAnswers.summary(card(questions: questions, reply: #"{"one":"B","many":["X","Y"]}"#))
    #expect(lines.map(\.answer) == ["B", "X, Y"])
    #expect(lines.first?.prompt == "One?")
    #expect(CardAnswers.summary(card(reply: "Fine")).map(\.answer) == ["Fine"])
}

@Test func onlyABareFileOpensAtOnce() {
    let file = ThyraRPC.MessageAttachment(label: "a", kind: .file, path: "/tmp/a.html")
    #expect(card(files: [file]).soleFile == "/tmp/a.html")
    #expect(card(body: "Look", files: [file]).soleFile == nil)
    #expect(card(files: [file, file]).soleFile == nil)
    #expect(card(questions: questions, files: [file]).soleFile == nil)
    #expect(card(files: [.init(label: "a", kind: .url, url: "https://e.org")]).soleFile == nil)
}

@MainActor @Test func livePagesStayInTheirFolder() throws {
    let home = try #require(URL(string: "https://h.example/api/connections/c/file/raw/1/w/filesystem/abc/tmp/run/index.html"))
    let page = LivePage(source: .address(home))
    #expect(page.allows(home))
    #expect(page.allows(home.deletingLastPathComponent().appending(path: "more/two.html")))
    #expect(!page.allows(try #require(URL(string: "https://h.example/api/health"))))
    #expect(!page.allows(try #require(URL(string: "https://other.example" + home.path))))
    #expect(!page.allows(home.deletingLastPathComponent().appending(path: "../../etc/x.html")))
    #expect(!LivePage(source: .text("")).allows(home))
}

@MainActor @Test func linksOpenOnlyWellFormedCards() throws {
    let id = "00000000-0000-4000-8000-000000000001"
    #expect(CardLink.id(in: try #require(URL(string: "thyra://card/" + id))) == id)
    for bad in ["thyra://card/", "thyra://card/x", "thyra://card/\(id)/more", "thyra://share/\(id)", "https://card/\(id)"] {
        #expect(CardLink.id(in: try #require(URL(string: bad))) == nil)
    }
}
