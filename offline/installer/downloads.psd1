# What the installer brings along ready-made. Every file is pinned.
@{
  WebView2 = @{
    # 96, the last version without the Edge sidebar.
    Url    = 'https://msedge.sf.dl.delivery.mp.microsoft.com/filestreamingservice/files/3717aef3-49b0-4c74-bf9c-8beee165346a/MicrosoftEdgeWebView2RuntimeInstallerX64.exe'
    Sha256 = '5abb7415fc870bc1d9c08b4d08bc1416889dfd798721bed7b5201ceff0276485'
  }
  Node = @{
    # The version Visual Studio 2019 has.
    Url    = 'https://nodejs.org/dist/v12.20.1/win-x64/node.exe'
    Sha256 = '45d3ccc859462d16ef29e6a007df43fb94524a3deac3e8539920089b4a7a5895'
  }
  NodeLicense = @{
    Url    = 'https://raw.githubusercontent.com/nodejs/node/v12.20.1/LICENSE'
    Sha256 = '221417a7ca275112a5ac54639b36ee3c5184e74631ea1e1b01b701293b655190'
  }
  Model = @{
    # Embeds documents, and is what the first start tests the engine with.
    Url    = 'https://huggingface.co/second-state/All-MiniLM-L6-v2-Embedding-GGUF/resolve/main/all-MiniLM-L6-v2-ggml-model-f16.gguf'
    Sha256 = '797b70c4edf85907fe0a49eb85811256f65fa0f7bf52166b147fd16be2be4662'
  }
  Vulkan = @{
    # The loader. Old graphics drivers have one that is too old for the engine.
    Url    = 'https://sdk.lunarg.com/sdk/download/1.4.370.0/windows/VulkanRT-X64-1.4.370.0-Components.zip'
    Sha256 = 'c6da9e9a9cd77302e93fa4d1c5e1bbe7587abad80108d5dbebebe0d9ee9dd82f'
    Member = 'VulkanRT-X64-1.4.370.0-Components/x64/vulkan-1.dll'
  }
  # What npx and uvx of MCP servers run as. Baseline: for CPUs without AVX2, too.
  Bun = @{
    Url    = 'https://registry.npmjs.org/@oven/bun-windows-x64-baseline/-/bun-windows-x64-baseline-1.5.0.tgz'
    Sha256 = 'ecdaed787540f1a5a0de97f00c6b020ffccbd1df645adc0d0c3a03b88cbceeee'
    Member = 'package/bin/bun.exe'
  }
  Uv = @{
    Url    = 'https://files.pythonhosted.org/packages/bf/58/06a44d31faa6c149eb8ff52b5f8788a1a7ab49a99600d648c49c96d0f53d/uv-0.14.0-py3-none-win_amd64.whl'
    Sha256 = 'bf2aa77b0798ddc74520593c4a89f37deca603761eec08a792587a934f42ecb3'
    Member = 'uv-0.14.0.data/scripts/uv.exe'
  }
  # Starts the shell as TrustedInstaller, if the user has set it to.
  NSudo = @{
    Url    = 'https://github.com/M2TeamArchived/NSudo/releases/download/9.0-Preview1/NSudo_9.0_Preview1_9.0.2676.0.zip'
    Sha256 = '2a4d3c5847fa9694c050448afaeac6fb3c9f41995c7a2f8ee4cbd015e18909eb'
    Member = 'x64/NSudoLG.exe'
  }
  SqliteVec = @{
    # Searches attached documents.
    Url    = 'https://registry.npmjs.org/sqlite-vec-windows-x64/-/sqlite-vec-windows-x64-0.1.9.tgz'
    Sha256 = 'd1ecef6e86cb0a7db8718800a667802e54069cf8db71ce23f6f8867fc42511e3'
    Member = 'package/vec0.dll'
  }
}
