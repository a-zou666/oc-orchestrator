// The host bridge is the only filesystem boundary used by the GUI bundle.
const script = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
try {
  $path = $env:OC_SETTINGS_PATH
  if (-not $path) { $path = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.oc-orchestrator/settings.json' }
  $parent = Split-Path -Parent $path
  if ($env:OC_SETTINGS_ACTION -eq 'read') {
    if (Test-Path -LiteralPath $path) { [Console]::Write([IO.File]::ReadAllText($path)) } else { [Console]::Write('null') }
  } else {
    $payload = $env:OC_SETTINGS_PAYLOAD
    for ($i = 1; $i -lt [int]$env:OC_SETTINGS_PARTS; $i++) { $payload += [Environment]::GetEnvironmentVariable('OC_SETTINGS_PAYLOAD_' + $i) }
    $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($payload))
    $null = ConvertFrom-Json $text
    $null = [IO.Directory]::CreateDirectory($parent)
    $lockPath = $path + '.lock'
    $lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')
    $temp = $path + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
    try {
      [IO.File]::WriteAllText($temp, $text, (New-Object Text.UTF8Encoding($false)))
      if (Test-Path -LiteralPath $path) { $backup = $path + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'; [IO.File]::Replace($temp, $path, $backup); [IO.File]::Delete($backup) } else { [IO.File]::Move($temp, $path) }
    } finally {
      if (Test-Path -LiteralPath $temp) { [IO.File]::Delete($temp) }
      $lock.Dispose()
      [IO.File]::Delete($lockPath)
    }
    [Console]::Write('true')
  }
} catch { [Console]::Error.Write('Shared settings operation failed: ' + $_.Exception.GetType().Name); exit 1 }
`;
function encode(text, utf16 = false) {
  const bytes = utf16 ? new Uint8Array(text.length * 2) : new TextEncoder().encode(text);
  if (utf16) for (let i = 0; i < text.length; i++) { bytes[i*2] = text.charCodeAt(i) & 255; bytes[i*2+1] = text.charCodeAt(i) >>> 8; }
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
const encodedScript = encode(script, true);
export function createSharedSettings(ctx) {
  async function invoke(action, config) {
    const env = { OC_SETTINGS_ACTION: action };
    if (config) {
      const payload = encode(JSON.stringify(config));
      const parts = payload.match(/.{1,16000}/g) ?? [''];
      env.OC_SETTINGS_PARTS = String(parts.length);
      parts.forEach((part, i) => { env[i ? 'OC_SETTINGS_PAYLOAD_' + i : 'OC_SETTINGS_PAYLOAD'] = part; });
    }
    const result = await ctx.bridge.invoke('plugin_exec_run', {
      bin: 'powershell.exe', args: ['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',encodedScript], env, timeoutMs: 15000,
    });
    if (!result || result.code !== 0) throw new Error('共享配置读写失败，请检查用户目录权限或是否有另一实例正在保存。');
    let value;
    try { value = JSON.parse(result.stdout.replace(/^\uFEFF/, '')); }
    catch { throw new Error('共享配置文件内容损坏，无法读取。'); }
    if (action === 'read' && value !== null && (typeof value !== 'object' || Array.isArray(value))) throw new Error('共享配置必须是 JSON object。');
    return value;
  }
  return { read: () => invoke('read'), write: (config) => invoke('write', config) };
}
