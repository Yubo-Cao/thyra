import CCitadelBcrypt
import CommonCrypto
import CryptoKit
import Foundation
import NIOCore
import NIOSSH

extension ByteBuffer {
    mutating func sshField() throws -> Data {
        guard let count = readInteger(as: UInt32.self), let bytes = readSlice(length: Int(count)) else {
            throw SSHError.invalidKey
        }
        return Data(bytes.readableBytesView)
    }

    mutating func putField(_ data: Data) {
        writeInteger(UInt32(data.count))
        writeBytes(data)
    }
}

enum OpenSSHIdentity {
    private static let header = "-----BEGIN OPENSSH PRIVATE KEY-----"
    private static let footer = "-----END OPENSSH PRIVATE KEY-----"
    private static let magic = Array("openssh-key-v1\0".utf8)

    static func decode(_ text: String, passphrase: String?) throws -> StoredIdentity {
        let lines = text.split(whereSeparator: \.isNewline)
        guard lines.first == Substring(header), lines.last == Substring(footer), lines.count >= 3,
            let data = Data(base64Encoded: lines.dropFirst().dropLast().joined()), data.count <= 1_048_576
        else {
            throw SSHError.invalidKey
        }
        var outer = ByteBuffer(bytes: data)
        guard outer.readBytes(length: magic.count) == magic else { throw SSHError.invalidKey }
        let cipher = String(decoding: try outer.sshField(), as: UTF8.self)
        let kdf = String(decoding: try outer.sshField(), as: UTF8.self)
        let options = try outer.sshField()
        guard outer.readInteger(as: UInt32.self) == 1 else { throw SSHError.invalidKey }
        let publicBlob = try outer.sshField()
        var plain = try outer.sshField()
        guard outer.readableBytes == 0, !plain.isEmpty else { throw SSHError.invalidKey }
        if cipher == "none" {
            guard kdf == "none", options.isEmpty, plain.count.isMultiple(of: 8) else { throw SSHError.invalidKey }
        } else {
            guard kdf == "bcrypt", ["aes128-ctr", "aes256-ctr"].contains(cipher), plain.count.isMultiple(of: 16) else {
                throw SSHError.unsupported("OpenSSH cipher or KDF")
            }
            guard let passphrase, !passphrase.isEmpty else { throw SSHError.passphraseRequired }
            plain = try decrypt(
                plain, options: options, passphrase: passphrase, keyLength: cipher == "aes128-ctr" ? 16 : 32)
        }
        var inner = ByteBuffer(bytes: plain)
        guard let check = inner.readInteger(as: UInt32.self), inner.readInteger(as: UInt32.self) == check else {
            throw SSHError.invalidKey
        }
        let type = String(decoding: try inner.sshField(), as: UTF8.self)
        let result: StoredIdentity
        switch type {
        case "ssh-ed25519":
            let pub = try inner.sshField()
            let pair = try inner.sshField()
            guard pub.count == 32, pair.count == 64, pair.suffix(32) == pub else { throw SSHError.invalidKey }
            result = .init(kind: .ed25519, bytes: pair.prefix(32))
        case "ecdsa-sha2-nistp256":
            guard try inner.sshField() == Data("nistp256".utf8) else { throw SSHError.invalidKey }
            let point = try inner.sshField()
            var scalar = try inner.sshField()
            if scalar.count == 33, scalar.first == 0 { scalar.removeFirst() }
            guard (1...32).contains(scalar.count) else { throw SSHError.invalidKey }
            let key = try P256.Signing.PrivateKey(
                rawRepresentation: Data(repeating: 0, count: 32 - scalar.count) + scalar)
            guard key.publicKey.x963Representation == point else { throw SSHError.invalidKey }
            result = .init(kind: .p256, bytes: key.rawRepresentation)
        case "ssh-rsa":
            for _ in 0..<6 {
                let integer = try inner.sshField()
                guard !integer.isEmpty, integer.count <= 2049 else { throw SSHError.invalidKey }
            }
            // Citadel imports the clear OpenSSH envelope and signs with the legacy ssh-rsa algorithm.
            // Re-pad to the clear cipher's block size when converting encrypted input.
            let fieldsEnd = inner.readerIndex
            _ = try inner.sshField()
            var body = ByteBuffer(bytes: plain.prefix(fieldsEnd))
            body.putField(Data())
            for n in 0..<((8 - body.readableBytes % 8) % 8) { body.writeInteger(UInt8(n + 1)) }
            var envelope = ByteBuffer(bytes: magic)
            for field in ["none", "none", ""] { envelope.putField(Data(field.utf8)) }
            envelope.writeInteger(UInt32(1))
            envelope.putField(publicBlob)
            envelope.putField(Data(body.readableBytesView))
            result = .init(
                kind: .rsa,
                bytes: Data("\(header)\n\(Data(envelope.readableBytesView).base64EncodedString())\n\(footer)".utf8))
        default: throw SSHError.unsupported("SSH key type \(type)")
        }
        if type != "ssh-rsa" { _ = try inner.sshField() }
        guard inner.readableBytes <= (cipher == "none" ? 8 : 16),
            inner.readableBytesView.enumerated().allSatisfy({ $0.element == UInt8($0.offset + 1) })
        else {
            throw SSHError.invalidKey
        }
        let authorized = try String(openSSHPublicKey: result.key().publicKey)
        guard authorized == "\(type) \(publicBlob.base64EncodedString())" else { throw SSHError.invalidKey }
        return result
    }

    private static let initializeBcrypt: Void = {
        citadel_set_crypto_hash_sha512 { output, input, count in
            _ = CC_SHA512(input, CC_LONG(count), output)
        }
    }()

    private static func decrypt(_ data: Data, options: Data, passphrase: String, keyLength: Int) throws -> Data {
        var reader = ByteBuffer(bytes: options)
        let salt = try reader.sshField()
        guard !salt.isEmpty, salt.count <= 1024, let rounds = reader.readInteger(as: UInt32.self),
            (1...1024).contains(rounds), reader.readableBytes == 0
        else { throw SSHError.invalidKey }
        _ = initializeBcrypt
        let password = Array(passphrase.utf8)
        var material = [UInt8](repeating: 0, count: keyLength + 16)
        guard
            citadel_bcrypt_pbkdf(password, password.count, Array(salt), salt.count, &material, keyLength + 16, rounds)
                == 0
        else {
            throw SSHError.invalidKey
        }
        var cryptor: CCCryptorRef?
        let status = CCCryptorCreateWithMode(
            CCOperation(kCCDecrypt), CCMode(kCCModeCTR), CCAlgorithm(kCCAlgorithmAES),
            CCPadding(ccNoPadding), Array(material.suffix(16)), Array(material.prefix(keyLength)),
            keyLength, nil, 0, 0, CCModeOptions(kCCModeOptionCTR_BE), &cryptor)
        guard status == kCCSuccess, let cryptor else { throw SSHError.invalidKey }
        defer { CCCryptorRelease(cryptor) }
        var result = [UInt8](repeating: 0, count: data.count)
        var written = 0
        guard CCCryptorUpdate(cryptor, Array(data), data.count, &result, data.count, &written) == kCCSuccess,
            written == data.count
        else { throw SSHError.invalidKey }
        return Data(result)
    }
}
