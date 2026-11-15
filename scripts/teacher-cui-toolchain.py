"""Extract official Microsoft build packages to an E: task-owned directory.

No MSI, elevation, registry writes, telemetry changes or system installation.
Compiler hashes are verified against the HTTPS Microsoft manifest. SDK packages
come from the official NuGet HTTPS endpoint; verify extracted tool Authenticode
signatures separately before execution (NuGet does not expose a SHA sidecar).
Visual Studio Build Tools and Windows SDK licenses apply to their use.
"""
import hashlib
import json
from pathlib import Path
import shutil
import urllib.request
import zipfile

ROOT = Path('E:/TeacherCuiToolchains/PortableBuild')
CACHE = ROOT / 'downloads'
DEST = ROOT / 'msvc'


def fetch(url):
    with urllib.request.urlopen(url, timeout=120) as response:
        return response.read()


def download(url, name, digest=None, algorithm='sha256'):
    CACHE.mkdir(parents=True, exist_ok=True)
    path = CACHE / name
    if not path.exists() or digest is not None and hashlib.new(algorithm, path.read_bytes()).digest() != digest:
        print('Downloading', name, flush=True)
        data = fetch(url)
        if digest is not None and hashlib.new(algorithm, data).digest() != digest:
            raise RuntimeError('Package integrity check failed: ' + name)
        path.write_bytes(data)
    return path


def extract(path, prefix, destination):
    destination.mkdir(parents=True, exist_ok=True)
    boundary = destination.resolve()
    with zipfile.ZipFile(path) as archive:
        for item in archive.infolist():
            name = item.filename.replace('\\', '/')
            if not name.startswith(prefix) or item.is_dir():
                continue
            out = (destination / name[len(prefix):]).resolve()
            if not out.is_relative_to(boundary):
                raise RuntimeError('Unsafe archive entry')
            out.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(item) as source, out.open('wb') as target:
                shutil.copyfileobj(source, target)


channel = json.loads(fetch('https://aka.ms/vs/17/release/channel'))
manifest_url = next(p for p in channel['channelItems'] if p['id'] == 'Microsoft.VisualStudio.Manifests.VisualStudio')['payloads'][0]['url']
packages = json.loads(fetch(manifest_url))['packages']
version = '14.44.17.14'
ids = [
    f'Microsoft.VC.{version}.Tools.HostX64.TargetX64.base',
    f'Microsoft.VC.{version}.Tools.HostX64.TargetX64.res.base',
    f'Microsoft.VC.{version}.CRT.Headers.base',
    f'Microsoft.VC.{version}.CRT.x64.Desktop.base',
    f'Microsoft.VC.{version}.CRT.x64.Store.base',
]
for identity in ids:
    package = next(p for p in packages if p['id'].lower() == identity.lower() and p.get('language') in (None, 'en-US'))
    for payload in package['payloads']:
        archive = download(payload['url'], payload['fileName'], bytes.fromhex(payload['sha256']))
        extract(archive, 'Contents/', DEST)

sdk_version = '10.0.26100.3916'
sdk_hashes = {
    'microsoft.windows.sdk.cpp': '21dfb5db3397425ee428e0fd54cedc51af52ddd10c82433a7cdb483ecbb284ad',
    'microsoft.windows.sdk.cpp.x64': 'ce31d6d47c1333c79501814538ad5f9dbdfb78ac0123fb0ec7978fccbc6a7e82',
}
for package, expected in sdk_hashes.items():
    url = f'https://api.nuget.org/v3-flatcontainer/{package}/{sdk_version}/{package}.{sdk_version}.nupkg'
    archive = download(url, package + '.nupkg', bytes.fromhex(expected))
    print('SDK archive SHA-256', package, hashlib.sha256(archive.read_bytes()).hexdigest(), flush=True)
    extract(archive, '', ROOT / package)
print('Compiler and SDK extracted; tool signatures must still be verified under', ROOT, flush=True)
