#!/usr/bin/env python3
"""stack-target-bundle.py — extrai o bundle verificado do fluxo de stacks.

Este helper existe para uso futuro DENTRO do instalador comum, no mesmo
processo e sob o mesmo lock de host já adquirido pelo chamador. Ele não
adquire lock, não lê manifesto, não renderiza, não aplica Compose, não escreve
catálogo, não faz rede e não descobre caminhos: o arquivo tar, o sha256
esperado e o diretório pai privado são injetados explicitamente.

Interface
=========

    python3 scripts/stack-target-bundle.py \
        --bundle /caminho/absoluto/bundle.tar \
        --sha256 sha256:<64 hex> \
        --parent /caminho/absoluto/pai

- `--bundle`: arquivo tar não compactado, regular, absoluto e legível. O
  helper recusa symlink, diretório, dispositivo, FIFO e arquivo maior que o
  limite de bundle.
- `--sha256`: digest esperado do arquivo inteiro, na forma `sha256:<hex>` ou
  somente `<hex>` (64 dígitos hexadecimais). O bundle é copiado para um
  snapshot privado e o hash é calculado sobre os bytes do snapshot antes de o
  tar ser aberto.
- `--parent`: diretório pai absoluto, existente e que não seja symlink. O
  helper cria dentro dele uma árvore nova com nome aleatório e permissão
  `0700`; o chamador não escolhe nem reutiliza o nome. O pai pode ser
  compartilhado (por exemplo, `/tmp/opencode`); a árvore criada é privada.

Sucesso: código `0`, stdout com uma única linha JSON:

    {"directories": N, "entries": N, "files": N,
     "ok": true, "sha256": "<hex>", "tree": "/caminho/absoluto/da/arvore"}

`tree` é o único caminho que o chamador deve usar no render/aplicação. A
árvore só é anunciada depois que todas as entradas foram validadas e
extraídas; não existe marcador nem saída de sucesso parcial. Em falha o stdout
fica vazio, o código de saída é diferente de `0` e stderr traz uma linha
`stack-target-bundle: <código>: <mensagem>`, sem conteúdo de arquivo.

Códigos de saída
================

- `0`: sucesso completo.
- `2`: uso inválido (argumento, caminho não absoluto, pai inválido, digest
  malformado).
- `3`: bundle ausente, não regular, symlink, ilegível, grande demais ou com
  sha256 divergente. Nada é extraído.
- `4`: tar inválido ou entrada recusada (travessia, caminho absoluto, nome
  ambíguo, duplicata, link simbólico/físico, tipo não regular, limites).
- `5`: falha de E/S durante a extração.
- `70`: falha interna inesperada.

Garantias de segurança
======================

- O hash é conferido sobre os bytes de um snapshot privado (`0600` em
  diretório `0700`) copiado do arquivo aberto com `O_NOFOLLOW`; o tar é aberto
  a partir desse mesmo descritor, depois da conferência. Assim os bytes
  extraídos são exatamente os bytes verificados, sem reabrir o caminho
  original.
- A árvore de destino é nova, privada (`0700`) e fica dentro do pai
  explicitado. Nada é extraído sobre o checkout, o bundle original ou o
  catálogo.
- Entradas são validadas antes de qualquer escrita: caminho relativo, sem
  `..`, `.`, componente vazio, barra invertida, dois-pontos, caractere de
  controle, nome não NFC, nome reservado do Windows, componente com espaço
  ou ponto final, caminho excessivamente longo/profundo, colisão de
  maiúsculas/minúsculas e conflito entre arquivo e diretório.
- Somente arquivos regulares e diretórios são aceitos. Symlink, hardlink,
  dispositivo, FIFO e qualquer outro tipo são recusados. Duplicatas, inclusive
  por normalização/case, são recusadas; não existe "último vence".
- A extração usa descritores relativos ao root com `O_NOFOLLOW` e
  `O_DIRECTORY`, cria arquivos com `O_EXCL` e `O_NOFOLLOW`, modo `0600`, e
  diretórios modo `0700`. Modo, dono e datas do tar não são confiados.
- Ao final de sucesso o snapshot é removido. Em qualquer falha o helper
  remove somente a árvore e o snapshot que criou, identificados por
  dispositivo/inode; nunca apaga caminho preexistente do chamador.

Limites documentados
====================

- bundle: 1 GiB;
- entradas: 10.000;
- total descompactado: 1 GiB;
- arquivo individual: 512 MiB;
- caminho: 1.024 bytes, componente: 255 bytes, profundidade: 32.

O tar aceito é o formato tar sem compressão (`tarfile` modo `r:`). Formatos
compactados, embora comuns, precisam ser descompactados pelo instalador antes
desta chamada; o helper não negocia formato.

Este arquivo é stdlib-only e não contém segredo, caminho corporativo, valor de
ambiente nem conteúdo de Compose.
"""

from __future__ import annotations

import argparse
import errno
import hashlib
import hmac
import json
import os
import re
import shutil
import stat
import sys
import tarfile
import tempfile
import unicodedata

EXIT_OK = 0
EXIT_USAGE = 2
EXIT_BUNDLE = 3
EXIT_ARCHIVE = 4
EXIT_EXTRACT = 5
EXIT_INTERNAL = 70

MAX_BUNDLE_BYTES = 1 * 1024**3
MAX_ENTRIES = 10_000
MAX_TOTAL_BYTES = 1 * 1024**3
MAX_FILE_BYTES = 512 * 1024**2
MAX_PATH_BYTES = 1024
MAX_COMPONENT_BYTES = 255
MAX_DEPTH = 32
CHUNK_SIZE = 1024 * 1024

DIGEST_PATTERN = re.compile(r"^[0-9a-f]{64}$")
DRIVE_PATTERN = re.compile(r"^[A-Za-z]:")
WINDOWS_RESERVED_PATTERN = re.compile(
    r"^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$",
    re.IGNORECASE,
)

O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
O_CLOEXEC = getattr(os, "O_CLOEXEC", 0)
O_DIRECTORY = getattr(os, "O_DIRECTORY", 0)


class BundleError(Exception):
    """Erro seguro do helper; a mensagem nunca carrega conteúdo de arquivo."""

    def __init__(self, code: str, message: str, exit_code: int) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.exit_code = exit_code


def _fail(code: str, message: str, exit_code: int) -> None:
    raise BundleError(code, message, exit_code)


def _identity(path: str) -> tuple[int, int]:
    info = os.lstat(path)
    return info.st_dev, info.st_ino


def _remove_own(path: str | None, identity: tuple[int, int] | None) -> bool:
    """Remove apenas o caminho criado por este processo, nunca um substituto.

    Devolve ``True`` quando o caminho já não existe ou foi removido e
    ``False`` quando o inode não é mais o criado pelo helper.
    """
    if path is None or identity is None:
        return True
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return True
    if stat.S_ISLNK(info.st_mode) or (info.st_dev, info.st_ino) != identity:
        return False
    shutil.rmtree(path)
    return True


def _remove_own_quiet(path: str | None, identity: tuple[int, int] | None) -> None:
    try:
        _remove_own(path, identity)
    except OSError:
        pass


def _parse_digest(value: str) -> str:
    text = value.strip().lower()
    if text.startswith("sha256:"):
        text = text[len("sha256:") :]
    if not DIGEST_PATTERN.fullmatch(text):
        _fail(
            "invalid-digest",
            "sha256 precisa ter 64 dígitos hexadecimais, com prefixo opcional sha256:",
            EXIT_USAGE,
        )
    return text


def _validate_parent(value: str) -> str:
    if not os.path.isabs(value):
        _fail("invalid-parent", "o diretório pai precisa ser absoluto", EXIT_USAGE)
    try:
        info = os.lstat(value)
    except FileNotFoundError:
        _fail("invalid-parent", "o diretório pai não existe", EXIT_USAGE)
    except OSError:
        _fail("invalid-parent", "o diretório pai não pôde ser lido", EXIT_USAGE)
    if stat.S_ISLNK(info.st_mode):
        _fail("invalid-parent", "o diretório pai não pode ser symlink", EXIT_USAGE)
    if not stat.S_ISDIR(info.st_mode):
        _fail("invalid-parent", "o diretório pai precisa ser um diretório", EXIT_USAGE)
    return value


def _open_bundle(value: str) -> tuple[int, int]:
    if not os.path.isabs(value):
        _fail("invalid-bundle", "o caminho do bundle precisa ser absoluto", EXIT_USAGE)
    try:
        info = os.lstat(value)
    except FileNotFoundError:
        _fail("bundle-missing", "o bundle não existe", EXIT_BUNDLE)
    except OSError:
        _fail("bundle-unreadable", "o bundle não pôde ser lido", EXIT_BUNDLE)
    if stat.S_ISLNK(info.st_mode):
        _fail("bundle-symlink", "o bundle não pode ser symlink", EXIT_BUNDLE)
    if not stat.S_ISREG(info.st_mode):
        _fail("bundle-not-regular", "o bundle precisa ser arquivo regular", EXIT_BUNDLE)
    if info.st_size > MAX_BUNDLE_BYTES:
        _fail("bundle-too-large", "o bundle excede o limite documentado", EXIT_BUNDLE)
    try:
        fd = os.open(value, os.O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    except OSError as error:
        if error.errno in (errno.ELOOP, errno.ENOENT, errno.EACCES):
            _fail("bundle-unreadable", "o bundle não pôde ser aberto com segurança", EXIT_BUNDLE)
        raise
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode):
            _fail("bundle-not-regular", "o bundle deixou de ser arquivo regular", EXIT_BUNDLE)
        if opened.st_size > MAX_BUNDLE_BYTES:
            _fail("bundle-too-large", "o bundle excede o limite documentado", EXIT_BUNDLE)
    except BaseException:
        os.close(fd)
        raise
    return fd, opened.st_size


def _copy_snapshot(source_fd: int, snapshot) -> tuple[int, str]:
    digest = hashlib.sha256()
    total = 0
    while True:
        chunk = os.read(source_fd, CHUNK_SIZE)
        if not chunk:
            break
        total += len(chunk)
        if total > MAX_BUNDLE_BYTES:
            _fail("bundle-too-large", "o bundle excede o limite documentado", EXIT_BUNDLE)
        digest.update(chunk)
        snapshot.write(chunk)
    snapshot.flush()
    os.fsync(snapshot.fileno())
    return total, digest.hexdigest()


def _canonical_components(member: tarfile.TarInfo) -> tuple[str, ...]:
    name = member.name
    if not isinstance(name, str) or name == "":
        _fail("unsafe-entry", "entrada sem nome", EXIT_ARCHIVE)
    try:
        name.encode("utf-8")
    except UnicodeEncodeError:
        _fail("unsafe-entry", "entrada com nome não codificável", EXIT_ARCHIVE)
    if "\\" in name or ":" in name:
        _fail("unsafe-entry", "entrada com separador ou dois-pontos ambíguo", EXIT_ARCHIVE)
    if name.startswith("/") or DRIVE_PATTERN.match(name):
        _fail("absolute-entry", "entrada com caminho absoluto", EXIT_ARCHIVE)
    for character in name:
        code = ord(character)
        if code < 0x20 or code == 0x7F or 0x80 <= code <= 0x9F:
            _fail("unsafe-entry", "entrada com caractere de controle", EXIT_ARCHIVE)
    if name.endswith("/"):
        if not member.isdir():
            _fail("unsafe-entry", "arquivo com barra final", EXIT_ARCHIVE)
        name = name[:-1]
    if name == "" or name.endswith("/"):
        _fail("unsafe-entry", "entrada com caminho vazio ou ambíguo", EXIT_ARCHIVE)
    components = name.split("/")
    if len(components) > MAX_DEPTH:
        _fail("entry-too-deep", "entrada excede a profundidade permitida", EXIT_ARCHIVE)
    for component in components:
        if component in ("", ".", ".."):
            _fail("unsafe-entry", "travessia, componente vazio ou ponto recusado", EXIT_ARCHIVE)
        if component != component.strip() or component.endswith("."):
            _fail("unsafe-entry", "componente com espaço ou ponto ambíguo", EXIT_ARCHIVE)
        if unicodedata.normalize("NFC", component) != component:
            _fail("unsafe-entry", "componente não está em NFC", EXIT_ARCHIVE)
        if WINDOWS_RESERVED_PATTERN.fullmatch(component):
            _fail("unsafe-entry", "nome reservado do Windows", EXIT_ARCHIVE)
        if len(component.encode("utf-8")) > MAX_COMPONENT_BYTES:
            _fail("entry-too-long", "componente excede o limite documentado", EXIT_ARCHIVE)
    path = "/".join(components)
    if len(path.encode("utf-8")) > MAX_PATH_BYTES:
        _fail("entry-too-long", "caminho excede o limite documentado", EXIT_ARCHIVE)
    return tuple(components)


def _validate_archive(tar: tarfile.TarFile) -> tuple[list[tuple[tarfile.TarInfo, tuple[str, ...], str]], int, int]:
    entries: list[tuple[tarfile.TarInfo, tuple[str, ...], str]] = []
    seen: dict[tuple[str, ...], str] = {}
    files: set[tuple[str, ...]] = set()
    total_bytes = 0
    file_count = 0
    directory_count = 0

    for index, member in enumerate(tar, start=1):
        if index > MAX_ENTRIES:
            _fail("archive-too-many-entries", "tar excede o limite de entradas", EXIT_ARCHIVE)
        if member.issym() or member.islnk():
            _fail("link-entry", "links simbólicos e físicos são recusados", EXIT_ARCHIVE)
        components = _canonical_components(member)
        key = tuple(component.casefold() for component in components)
        if key in seen:
            _fail("duplicate-entry", "entrada duplicada ou ambígua", EXIT_ARCHIVE)
        if member.isdir():
            if member.size != 0:
                _fail("invalid-directory", "diretório com tamanho diferente de zero", EXIT_ARCHIVE)
            kind = "dir"
            directory_count += 1
        elif member.isreg():
            if member.size < 0 or member.size > MAX_FILE_BYTES:
                _fail("file-too-large", "arquivo excede o limite documentado", EXIT_ARCHIVE)
            total_bytes += member.size
            if total_bytes > MAX_TOTAL_BYTES:
                _fail("archive-too-large", "conteúdo descompactado excede o limite", EXIT_ARCHIVE)
            kind = "file"
            files.add(key)
            file_count += 1
        else:
            _fail("unsupported-entry-type", "somente arquivos regulares e diretórios", EXIT_ARCHIVE)
        seen[key] = kind
        entries.append((member, components, kind))

    for key in seen:
        for depth in range(1, len(key)):
            if key[:depth] in files:
                _fail("path-conflict", "arquivo usado como diretório de outra entrada", EXIT_ARCHIVE)
    return entries, file_count, directory_count


def _ensure_parent(root_fd: int, components: tuple[str, ...]) -> int:
    fd = os.dup(root_fd)
    try:
        for component in components:
            try:
                next_fd = os.open(
                    component,
                    os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC,
                    dir_fd=fd,
                )
            except FileNotFoundError:
                os.mkdir(component, 0o700, dir_fd=fd)
                next_fd = os.open(
                    component,
                    os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC,
                    dir_fd=fd,
                )
            os.close(fd)
            fd = next_fd
        return fd
    except BaseException:
        os.close(fd)
        raise


def _write_all(fd: int, chunk: bytes) -> None:
    view = memoryview(chunk)
    while view:
        written = os.write(fd, view)
        if written <= 0:
            raise OSError(errno.EIO, "escrita incompleta")
        view = view[written:]


def _extract_entry(
    tar: tarfile.TarFile,
    root_fd: int,
    member: tarfile.TarInfo,
    components: tuple[str, ...],
    kind: str,
) -> None:
    parent_fd = _ensure_parent(root_fd, components[:-1])
    try:
        if kind == "dir":
            try:
                os.mkdir(components[-1], 0o700, dir_fd=parent_fd)
            except FileExistsError:
                pass
            directory_fd = os.open(
                components[-1],
                os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC,
                dir_fd=parent_fd,
            )
            os.close(directory_fd)
            return

        file_fd = os.open(
            components[-1],
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | O_NOFOLLOW | O_CLOEXEC,
            0o600,
            dir_fd=parent_fd,
        )
    finally:
        os.close(parent_fd)

    try:
        os.fchmod(file_fd, 0o600)
        source = tar.extractfile(member)
        if source is None:
            _fail("archive-invalid", "arquivo regular sem conteúdo no tar", EXIT_ARCHIVE)
        try:
            written = 0
            while True:
                chunk = source.read(CHUNK_SIZE)
                if not chunk:
                    break
                written += len(chunk)
                if written > member.size:
                    _fail("size-mismatch", "conteúdo maior que o tamanho declarado", EXIT_ARCHIVE)
                _write_all(file_fd, chunk)
            if written != member.size:
                _fail("size-mismatch", "conteúdo menor que o tamanho declarado", EXIT_ARCHIVE)
            os.fsync(file_fd)
        finally:
            source.close()
    finally:
        os.close(file_fd)


def _extract_archive(
    tar: tarfile.TarFile,
    entries: list[tuple[tarfile.TarInfo, tuple[str, ...], str]],
    tree: str,
) -> None:
    root_fd = os.open(
        tree,
        os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC,
    )
    try:
        for member, components, kind in entries:
            _extract_entry(tar, root_fd, member, components, kind)
    finally:
        os.close(root_fd)


def _run(bundle_path: str, digest_value: str, parent: str) -> dict[str, object]:
    expected = _parse_digest(digest_value)
    parent = _validate_parent(parent)
    bundle_fd, _bundle_size = _open_bundle(bundle_path)

    work: str | None = None
    work_identity: tuple[int, int] | None = None
    tree: str | None = None
    tree_identity: tuple[int, int] | None = None
    success = False
    result: dict[str, object] | None = None

    try:
        try:
            work = tempfile.mkdtemp(prefix=".stack-target-bundle-snapshot-", dir=parent)
            work_identity = _identity(work)
            os.chmod(work, 0o700)
            snapshot_path = os.path.join(work, "bundle.tar")
            snapshot_fd = os.open(
                snapshot_path,
                os.O_RDWR | os.O_CREAT | os.O_EXCL | O_NOFOLLOW | O_CLOEXEC,
                0o600,
            )
            snapshot = os.fdopen(snapshot_fd, "w+b")
        except OSError:
            _fail("snapshot-failed", "não foi possível criar o snapshot privado", EXIT_BUNDLE)

        try:
            try:
                _total, digest = _copy_snapshot(bundle_fd, snapshot)
            except OSError:
                _fail("bundle-unreadable", "falha ao copiar o bundle", EXIT_BUNDLE)
            if not hmac.compare_digest(digest, expected):
                _fail("digest-mismatch", "o sha256 do bundle não confere", EXIT_BUNDLE)

            snapshot.seek(0)
            try:
                tar = tarfile.open(fileobj=snapshot, mode="r:")
            except (tarfile.TarError, EOFError, OSError):
                _fail("invalid-tar", "o bundle não é um tar válido", EXIT_ARCHIVE)

            with tar:
                try:
                    entries, file_count, directory_count = _validate_archive(tar)
                except (tarfile.TarError, EOFError):
                    _fail("invalid-tar", "o tar não pôde ser lido", EXIT_ARCHIVE)

                try:
                    tree = tempfile.mkdtemp(prefix="stack-target-", dir=parent)
                    tree_identity = _identity(tree)
                    os.chmod(tree, 0o700)
                except OSError:
                    _fail("tree-create-failed", "não foi possível criar a árvore privada", EXIT_EXTRACT)

                try:
                    _extract_archive(tar, entries, tree)
                except BundleError:
                    raise
                except (tarfile.TarError, EOFError):
                    _fail("invalid-tar", "falha ao ler o conteúdo do tar", EXIT_ARCHIVE)
                except OSError:
                    _fail("extract-failed", "falha de E/S durante a extração", EXIT_EXTRACT)
        finally:
            snapshot.close()
            os.close(bundle_fd)
            bundle_fd = -1

        try:
            if not _remove_own(work, work_identity):
                _fail("cleanup-failed", "o snapshot privado foi substituído", EXIT_EXTRACT)
        except OSError:
            _fail("cleanup-failed", "não foi possível remover o snapshot privado", EXIT_EXTRACT)
        work = None
        work_identity = None

        result = {
            "ok": True,
            "sha256": expected,
            "tree": tree,
            "entries": file_count + directory_count,
            "files": file_count,
            "directories": directory_count,
        }
        success = True
        return result
    finally:
        if bundle_fd >= 0:
            try:
                os.close(bundle_fd)
            except OSError:
                pass
        if not success:
            _remove_own_quiet(tree, tree_identity)
            _remove_own_quiet(work, work_identity)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        allow_abbrev=False,
        description=(
            "Extrai um bundle tar previamente verificado por sha256 para uma "
            "árvore nova e privada dentro do diretório pai explícito."
        ),
    )
    parser.add_argument("--bundle", required=True, help="arquivo tar absoluto")
    parser.add_argument("--sha256", required=True, help="sha256 esperado do arquivo")
    parser.add_argument("--parent", required=True, help="diretório pai absoluto e existente")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    try:
        result = _run(args.bundle, args.sha256, args.parent)
    except BundleError as error:
        sys.stderr.write(f"stack-target-bundle: {error.code}: {error.message}\n")
        return error.exit_code
    except (tarfile.TarError, EOFError):
        sys.stderr.write("stack-target-bundle: invalid-tar: o tar não pôde ser lido\n")
        return EXIT_ARCHIVE
    except OSError:
        sys.stderr.write("stack-target-bundle: io-failed: falha de E/S\n")
        return EXIT_EXTRACT
    except Exception:
        sys.stderr.write("stack-target-bundle: internal: falha inesperada\n")
        return EXIT_INTERNAL
    sys.stdout.write(json.dumps(result, sort_keys=True, separators=(",", ":")) + "\n")
    return EXIT_OK


if __name__ == "__main__":
    raise SystemExit(main())
