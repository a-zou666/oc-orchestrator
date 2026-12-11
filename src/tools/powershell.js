// The script is constant. All user data travels in an independent Base64 JSON env value.
export const POWERSHELL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)

function Assert-Path([string]$path, [bool]$allowMissing) {
  $candidate = [IO.Path]::GetFullPath($path)
  $prefix = $script:root.TrimEnd([char]92) + '\'
  if (-not $candidate.Equals($script:root, [StringComparison]::OrdinalIgnoreCase) -and
      -not $candidate.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Path escapes the active workspace.'
  }
  $cursor = [IO.Path]::GetPathRoot($candidate)
  $parts = $candidate.Substring($cursor.Length).Split([char]92)
  $missing = $false
  foreach ($part in $parts) {
    if ($part.Length -eq 0) { continue }
    if ($part -eq '.' -or $part -eq '..' -or $part -match '[<>:"|?*\x00-\x1f]' -or
        $part -match '[. ]$' -or $part -match '^(?i:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)') {
      throw 'Unsafe Windows path component.'
    }
    if (-not $missing) {
      $entry = @(Get-ChildItem -LiteralPath $cursor -Force | Where-Object { $_.Name -ieq $part })
      if ($entry.Count -eq 0 -and (Test-Path -LiteralPath ([IO.Path]::Combine($cursor, $part)))) {
        $entry = @(Get-Item -LiteralPath ([IO.Path]::Combine($cursor, $part)) -Force)
      }
      if ($entry.Count -gt 0) {
        if (($entry[0].Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
          throw 'Symbolic links and reparse points are not allowed in workspace paths.'
        }
      } else {
        $missing = $true
      }
    }
    $cursor = [IO.Path]::Combine($cursor, $part)
  }
  if ($missing -and -not $allowMissing) { throw ('Path does not exist: ' + $candidate) }
  return $candidate
}

$script:boundedCapture = $false
$script:captureLimit = 100000

function Invoke-Captured([string]$bin, [string]$arguments, [int]$timeoutMs) {
  $info = [Diagnostics.ProcessStartInfo]::new()
  $info.FileName = $bin
  $info.Arguments = $arguments
  $info.WorkingDirectory = $script:root
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $info.StandardOutputEncoding = [Text.Encoding]::UTF8
  $info.StandardErrorEncoding = [Text.Encoding]::UTF8
  foreach ($key in @($info.EnvironmentVariables.Keys)) {
    if ([string]$key -like 'GIT_*') { $info.EnvironmentVariables.Remove([string]$key) }
  }
  $process = [Diagnostics.Process]::new()
  $process.StartInfo = $info
  try {
    if (-not $process.Start()) { throw ('Could not start ' + $bin) }
    $boundedReaders = $null
    if ($script:boundedCapture) { $boundedReaders = [OcBoundedProcessOutput]::Start($process, [int]$script:captureLimit) }
    else {
      $stdoutTask = $process.StandardOutput.ReadToEndAsync()
      $stderrTask = $process.StandardError.ReadToEndAsync()
    }
    $timedOut = -not $process.WaitForExit($timeoutMs)
    if ($timedOut) {
      $kill = [Diagnostics.ProcessStartInfo]::new()
      $kill.FileName = [IO.Path]::Combine($env:SystemRoot, 'System32\taskkill.exe')
      $kill.Arguments = '/PID ' + $process.Id + ' /T /F'
      $kill.UseShellExecute = $false
      $kill.CreateNoWindow = $true
      $kill.RedirectStandardOutput = $true
      $kill.RedirectStandardError = $true
      $killer = [Diagnostics.Process]::Start($kill)
      try {
        $killOutput = $killer.StandardOutput.ReadToEnd()
        $killError = $killer.StandardError.ReadToEnd()
        $killer.WaitForExit()
        if ($killer.ExitCode -ne 0 -and -not $process.HasExited) { throw ('Could not stop timed-out command: ' + $killOutput + $killError) }
      } finally { $killer.Dispose() }
    }
    $process.WaitForExit()
    if ($boundedReaders) {
      $stdoutResult = $boundedReaders.Item1.GetAwaiter().GetResult()
      $stderrResult = $boundedReaders.Item2.GetAwaiter().GetResult()
      $stdout = $stdoutResult.Item1
      $stderr = $stderrResult.Item1
      $truncated = $stdoutResult.Item2 -or $stderrResult.Item2
    } else {
      $stdout = $stdoutTask.GetAwaiter().GetResult()
      $stderr = $stderrTask.GetAwaiter().GetResult()
      $limit = 100000
      $truncated = $stdout.Length -gt $limit -or $stderr.Length -gt $limit
      if ($stdout.Length -gt $limit) { $stdout = $stdout.Substring(0, $limit) }
      if ($stderr.Length -gt $limit) { $stderr = $stderr.Substring(0, $limit) }
    }
    $code = $process.ExitCode
    if ($timedOut) { $code = 124 }
    return @{ exitCode = $code; code = $code; stdout = $stdout; stderr = $stderr; timedOut = $timedOut; truncated = $truncated }
  } finally { $process.Dispose() }
}

try {
  $encodedPayload = $env:OC_TOOL_PAYLOAD_B64
  for ($index = 1; $index -lt [int]$env:OC_TOOL_PAYLOAD_PARTS; $index++) {
    $encodedPayload += [Environment]::GetEnvironmentVariable('OC_TOOL_PAYLOAD_B64_' + $index)
  }
  $payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encodedPayload)) | ConvertFrom-Json
  if ($payload.phase -notin @('planning', 'executing')) { throw 'Unknown tool phase.' }
  if ($payload.phase -eq 'planning' -and $payload.action -notin @('read_file', 'grep', 'list_dir')) { throw 'Planner tool permission denied.' }
  $script:root = [IO.Path]::GetFullPath([string]$payload.workspacePath)
  if ($script:root.Length -gt 3) {
    $script:root = $script:root.TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)
  }
  if ($script:root -notmatch '^[a-zA-Z]:\\') { throw 'Workspace must be an absolute local Windows path.' }
  $null = Assert-Path $script:root $false
  if (-not [IO.Directory]::Exists($script:root)) { throw 'Workspace is not a directory.' }
  $inputData = $payload.input
  $result = $null
  switch ([string]$payload.action) {
    'read_file' {
      $target = Assert-Path ([string]$inputData.path) $false
      if (-not [IO.File]::Exists($target)) { throw 'read_file requires a regular file.' }
      $reader = [IO.StreamReader]::new($target, [Text.UTF8Encoding]::new($false, $true), $true)
      try {
        $buffer = [char[]]::new(1048576)
        $count = $reader.ReadBlock($buffer, 0, $buffer.Length)
        $content = [string]::new($buffer, 0, $count)
        if ($content.IndexOf([char]0) -ge 0) { throw 'read_file does not support binary files.' }
        $result = @{ path = $target; content = $content; truncated = -not $reader.EndOfStream }
      } finally { $reader.Dispose() }
    }
    'list_dir' {
      $target = Assert-Path ([string]$inputData.path) $false
      if (-not [IO.Directory]::Exists($target)) { throw 'list_dir requires a directory.' }
      $items = @(Get-ChildItem -LiteralPath $target -Force | Select-Object -First 1001)
      $entries = @($items | Select-Object -First 1000 | ForEach-Object {
        @{ name = $_.Name; path = $_.FullName; isDirectory = $_.PSIsContainer; isLink = (($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) }
      })
      $result = @{ path = $target; entries = $entries; truncated = $items.Count -gt 1000 }
    }
    'grep' {
      $target = Assert-Path ([string]$inputData.path) $false
      if (-not [IO.Directory]::Exists($target)) { throw 'grep requires a directory.' }
      $regex = [regex]::new([string]$inputData.pattern, [Text.RegularExpressions.RegexOptions]::None, [TimeSpan]::FromSeconds(1))
      $directories = [Collections.Generic.Stack[string]]::new()
      $directories.Push($target)
      $matches = [Collections.Generic.List[object]]::new()
      $scanned = 0
      $skipped = 0
      $truncated = $false
      :search while ($directories.Count -gt 0) {
        $directory = Assert-Path $directories.Pop() $false
        foreach ($entry in Get-ChildItem -LiteralPath $directory -Force) {
          if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { $skipped++; continue }
          if ($entry.PSIsContainer) {
            if ($entry.Name -in @('.git', 'node_modules')) { $skipped++; continue }
            $directories.Push($entry.FullName)
            continue
          }
          if ($entry.Length -gt 2097152) { $skipped++; continue }
          if ($scanned -ge 10000) { $truncated = $true; break search }
          $safeFile = Assert-Path $entry.FullName $false
          $scanned++
          $bytes = [IO.File]::ReadAllBytes($safeFile)
          if ([Array]::IndexOf($bytes, [byte]0) -ge 0) { $skipped++; continue }
          try { $content = [Text.UTF8Encoding]::new($false, $true).GetString($bytes) }
          catch [Text.DecoderFallbackException] { $skipped++; continue }
          if ($content.IndexOf([char]0) -ge 0) { $skipped++; continue }
          $lineNumber = 0
          foreach ($line in [regex]::Split($content, '\r?\n')) {
            $lineNumber++
            if ($regex.IsMatch($line)) {
              $matches.Add(@{ path = $safeFile; line = $lineNumber; text = $line.Substring(0, [Math]::Min(2000, $line.Length)) })
              if ($matches.Count -ge [int]$inputData.max_results) { $truncated = $true; break search }
            }
          }
        }
      }
      $result = @{ matches = @($matches.ToArray()); truncated = $truncated; scannedFiles = $scanned; skippedFilesOrDirectories = $skipped }
    }
    'write_file' {
      $target = Assert-Path ([string]$inputData.path) $true
      if ($target.Equals($script:root, [StringComparison]::OrdinalIgnoreCase)) { throw 'Cannot write to workspace root.' }
      $parent = [IO.Path]::GetDirectoryName($target)
      $null = [IO.Directory]::CreateDirectory($parent)
      $null = Assert-Path $target $true
      [IO.File]::WriteAllText($target, [string]$inputData.content, [Text.UTF8Encoding]::new($false))
      $result = @{ path = $target; written = $true; bytesWritten = [Text.Encoding]::UTF8.GetByteCount([string]$inputData.content) }
    }
    'run_command' {
      $cwd = Assert-Path ([string]$inputData.cwd) $false
      if (-not [IO.Directory]::Exists($cwd)) { throw 'Command cwd must be a directory.' }
      $childScript = @'
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$encodedPayload = $env:OC_TOOL_PAYLOAD_B64
for ($index = 1; $index -lt [int]$env:OC_TOOL_PAYLOAD_PARTS; $index++) {
  $encodedPayload += [Environment]::GetEnvironmentVariable('OC_TOOL_PAYLOAD_B64_' + $index)
}
$payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encodedPayload)) | ConvertFrom-Json
try {
  Set-Location -LiteralPath ([string]$payload.input.cwd)
  $global:LASTEXITCODE = 0
  & ([scriptblock]::Create([string]$payload.input.command))
  $succeeded = $?
  $code = $global:LASTEXITCODE
  if (-not $succeeded -and $code -eq 0) { $code = 1 }
  exit $code
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
'@
      $encodedChild = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($childScript))
      $result = Invoke-Captured 'powershell.exe' ('-NoLogo -NoProfile -NonInteractive -EncodedCommand ' + $encodedChild) ([int]$inputData.timeout_ms)
      $result.command = [string]$inputData.command
      $result.cwd = $cwd
      $result.output = $result.stdout + $result.stderr
    }
    'git_diff' {
      $workspaceRoot = $script:root
      $gitSource = $env:OC_TOOL_GIT_SOURCE_B64
      for ($index = 1; $index -lt [int]$env:OC_TOOL_GIT_SOURCE_PARTS; $index++) {
        $gitSource += [Environment]::GetEnvironmentVariable('OC_TOOL_GIT_SOURCE_B64_' + $index)
      }
      $result = & ([scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($gitSource))))
    }
    default { throw ('Unsupported tool action: ' + [string]$payload.action) }
  }
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject $result -Depth 12 -Compress))
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`;

const POWERSHELL_GIT_SCRIPT = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading.Tasks;
public static class OcBoundedProcessOutput {
  public static Tuple<string, bool> Read(Stream stream, int limit) {
    using (var output = new MemoryStream()) {
      var buffer = new byte[8192];
      var truncated = false;
      int count;
      while ((count = stream.Read(buffer, 0, buffer.Length)) > 0) {
        var remaining = limit - (int)output.Length;
        if (remaining > 0) output.Write(buffer, 0, Math.Min(remaining, count));
        if (count > remaining) truncated = true;
      }
      return Tuple.Create(Encoding.UTF8.GetString(output.ToArray()), truncated);
    }
  }
  public static Tuple<Task<Tuple<string, bool>>, Task<Tuple<string, bool>>> Start(Process process, int limit) {
    var stdout = Task.Run(() => Read(process.StandardOutput.BaseStream, limit));
    var stderr = Task.Run(() => Read(process.StandardError.BaseStream, limit));
    return Tuple.Create(stdout, stderr);
  }
}
'@

function Quote-ProcessArgument([string]$value) {
  $builder = [Text.StringBuilder]::new()
  $null = $builder.Append([char]34)
  $slashes = 0
  foreach ($character in $value.ToCharArray()) {
    if ($character -eq [char]92) { $slashes++; continue }
    if ($character -eq [char]34) {
      for ($index = 0; $index -lt (2 * $slashes + 1); $index++) { $null = $builder.Append([char]92) }
      $null = $builder.Append([char]34)
    } else {
      for ($index = 0; $index -lt $slashes; $index++) { $null = $builder.Append([char]92) }
      $null = $builder.Append($character)
    }
    $slashes = 0
  }
  for ($index = 0; $index -lt (2 * $slashes); $index++) { $null = $builder.Append([char]92) }
  $null = $builder.Append([char]34)
  return $builder.ToString()
}

function Get-GitPaths([string]$value) {
  if ([string]::IsNullOrEmpty($value)) { return @() }
  return @($value.Split([char]0) | Where-Object { $_.Length -gt 0 })
}

function Test-ReparsePath([string]$relativePath) {
  $cursor = $workspaceRoot
  foreach ($part in $relativePath.Split([char]47)) {
    if ($part.Length -eq 0) { continue }
    $cursor = [IO.Path]::Combine($cursor, $part)
    if (-not (Test-Path -LiteralPath $cursor)) { return $false }
    if (([IO.File]::GetAttributes($cursor) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { return $true }
  }
  return $false
}

function Get-FileHasNul([string]$path) {
  $stream = [IO.File]::OpenRead($path)
  try {
    $buffer = [byte[]]::new(8192)
    $count = $stream.Read($buffer, 0, $buffer.Length)
    for ($index = 0; $index -lt $count; $index++) { if ($buffer[$index] -eq 0) { return $true } }
    return $false
  } finally { $stream.Dispose() }
}

function Limit-TextBytes([string]$value, [int]$maxBytes, [ref]$wasTruncated) {
  if ([Text.Encoding]::UTF8.GetByteCount($value) -le $maxBytes) { return $value }
  $wasTruncated.Value = $true
  $low = 0
  $high = $value.Length
  while ($low -lt $high) {
    $middle = [int][Math]::Ceiling(($low + $high) / 2)
    if ([Text.Encoding]::UTF8.GetByteCount($value.Substring(0, $middle)) -le $maxBytes) { $low = $middle }
    else { $high = $middle - 1 }
  }
  if ($low -gt 0 -and $low -lt $value.Length -and [char]::IsHighSurrogate($value[$low - 1])) { $low-- }
  return $value.Substring(0, $low)
}

Push-Location -LiteralPath $workspaceRoot
try {
  $script:boundedCapture = $true
  $script:captureLimit = 50000
  if (-not (Get-Command git.exe -ErrorAction SilentlyContinue)) {
    throw 'git_diff requires git.exe, but Git was not found on PATH.'
  }
  $gitConfig = '--no-optional-locks -c core.fsmonitor=false -c core.quotepath=false -c submodule.recurse=false '
  $repository = Invoke-Captured 'git.exe' ($gitConfig + 'rev-parse --show-toplevel') 15000
  if ($repository.exitCode -ne 0) {
    if ($repository.stderr -match '(?i)not a git repository') {
      return @{
        diff = ''; staged = ''; unstaged = ''; untracked = ''; nonGit = $true; includesUntracked = $false; truncated = $false
        summary = @{ message = 'Workspace is not inside a Git repository.'; stagedFiles = 0; unstagedFiles = 0; untrackedFiles = 0; includedUntrackedFiles = 0; skippedLinkFiles = 0; binaryFiles = 0; previewBytes = 0 }
      }
    }
    throw ('git rev-parse failed (exit ' + $repository.exitCode + '): ' + $repository.stderr)
  }

  $baseArgs = $gitConfig + 'diff --no-ext-diff --no-textconv --no-color --ignore-submodules=all '
  $unstaged = Invoke-Captured 'git.exe' ($baseArgs + '-- .') 25000
  $staged = Invoke-Captured 'git.exe' ($baseArgs + '--cached -- .') 25000
  $unstagedNames = Invoke-Captured 'git.exe' ($gitConfig + 'diff --name-only -z -- .') 15000
  $stagedNames = Invoke-Captured 'git.exe' ($gitConfig + 'diff --cached --name-only -z -- .') 15000
  $untrackedNames = Invoke-Captured 'git.exe' ($gitConfig + 'ls-files --others --exclude-standard -z -- .') 15000
  foreach ($status in @($unstaged, $staged, $unstagedNames, $stagedNames, $untrackedNames)) {
    if ($status.exitCode -ne 0) { throw ('Git diff inspection failed (exit ' + $status.exitCode + '): ' + $status.stderr) }
  }

  $paths = @(Get-GitPaths $untrackedNames.stdout)
  $stagedPaths = @(Get-GitPaths $stagedNames.stdout)
  $unstagedPaths = @(Get-GitPaths $unstagedNames.stdout)
  $untrackedParts = [Collections.Generic.List[string]]::new()
  $skippedLinks = 0
  $binaryFiles = 0
  $included = 0
  $untrackedBytes = 0L
  $truncated = $unstaged.truncated -or $staged.truncated -or $unstagedNames.truncated -or $stagedNames.truncated -or $untrackedNames.truncated
  $maxFiles = 100
  $maxUntrackedBytes = 1048576
  $maxFileBytes = 65536
  for ($index = 0; $index -lt $paths.Count; $index++) {
    if ($index -ge $maxFiles) { $truncated = $true; break }
    $relative = $paths[$index]
    if (Test-ReparsePath $relative) { $skippedLinks++; continue }
    $filePath = [IO.Path]::GetFullPath([IO.Path]::Combine($workspaceRoot, $relative.Replace([char]47, [IO.Path]::DirectorySeparatorChar)))
    if (-not [IO.File]::Exists($filePath)) { continue }
    $fileInfo = [IO.FileInfo]::new($filePath)
    if ($fileInfo.Length -gt $maxFileBytes -or ($untrackedBytes + $fileInfo.Length) -gt $maxUntrackedBytes) {
      $untrackedParts.Add(('Untracked preview omitted (file or aggregate byte limit): ' + $relative + [char]10))
      $truncated = $true
      continue
    }
    $untrackedBytes += $fileInfo.Length
    if (Get-FileHasNul $filePath) { $binaryFiles++ }
    $pathArg = Quote-ProcessArgument $relative
    $preview = Invoke-Captured 'git.exe' ($gitConfig + 'diff --no-index --no-ext-diff --no-textconv --no-color -- /dev/null ' + $pathArg) 15000
    if ($preview.exitCode -gt 1) { throw ('git diff for untracked file failed (exit ' + $preview.exitCode + '): ' + $preview.stderr) }
    $untrackedParts.Add($preview.stdout)
    $included++
    if ($preview.truncated) { $truncated = $true }
  }

  $untracked = Limit-TextBytes ([string]::Join('', $untrackedParts.ToArray())) 50000 ([ref]$truncated)
  $unstagedText = Limit-TextBytes $unstaged.stdout 50000 ([ref]$truncated)
  $stagedText = Limit-TextBytes $staged.stdout 50000 ([ref]$truncated)
  $combined = Limit-TextBytes ($unstagedText + $stagedText + $untracked) 150000 ([ref]$truncated)
  return @{
    diff = $combined; unstaged = $unstagedText; staged = $stagedText; untracked = $untracked
    nonGit = $false; includesUntracked = $included -gt 0; truncated = $truncated
    summary = @{
      stagedFiles = $stagedPaths.Count; unstagedFiles = $unstagedPaths.Count
      untrackedFiles = $paths.Count; includedUntrackedFiles = $included; skippedLinkFiles = $skippedLinks
      binaryFiles = $binaryFiles; previewBytes = [Text.Encoding]::UTF8.GetByteCount($combined)
      message = 'Git changes include staged, unstaged, and untracked files.'
    }
  }
} finally {
  $script:boundedCapture = $false
  Pop-Location
}
`;

function base64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

const scriptBytes = new Uint8Array(POWERSHELL_SCRIPT.length * 2);
for (let index = 0; index < POWERSHELL_SCRIPT.length; index++) {
  const char = POWERSHELL_SCRIPT.charCodeAt(index);
  scriptBytes[index * 2] = char & 255;
  scriptBytes[index * 2 + 1] = char >>> 8;
}
const encodedScript = base64(scriptBytes);

export function bridgeRequest(phase, action, workspacePath, input) {
  const encodedPayload = base64(new TextEncoder().encode(JSON.stringify({ phase, action, workspacePath, input })));
  const chunks = [];
  for (let offset = 0; offset < encodedPayload.length; offset += 16000) {
    chunks.push(encodedPayload.slice(offset, offset + 16000));
  }
  const env = { OC_TOOL_PAYLOAD_B64: chunks[0], OC_TOOL_PAYLOAD_PARTS: String(chunks.length) };
  for (let index = 1; index < chunks.length; index++) env["OC_TOOL_PAYLOAD_B64_" + index] = chunks[index];
  if (action === "git_diff") {
    const gitScript = base64(new TextEncoder().encode(POWERSHELL_GIT_SCRIPT));
    const gitChunks = [];
    for (let offset = 0; offset < gitScript.length; offset += 16000) gitChunks.push(gitScript.slice(offset, offset + 16000));
    env.OC_TOOL_GIT_SOURCE_B64 = gitChunks[0];
    env.OC_TOOL_GIT_SOURCE_PARTS = String(gitChunks.length);
    for (let index = 1; index < gitChunks.length; index++) env["OC_TOOL_GIT_SOURCE_B64_" + index] = gitChunks[index];
  }
  return {
    bin: "powershell.exe",
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodedScript],
    env,
    timeoutMs: action === "run_command" ? input.timeout_ms + 10000 : action === "git_diff" ? 65000 : 60000,
  };
}
