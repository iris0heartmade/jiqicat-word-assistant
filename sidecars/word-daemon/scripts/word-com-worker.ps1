# Persistent STA PowerShell Word COM Worker for Jiqicat Word Assistant
# Wire protocol:
#   stdin  -> one Base64(UTF-8 JSON) line: {"id":"...", "action":"...", "params":{...}}
#   stdout -> "B64:" + Base64(UTF-8 JSON) line: {"id":"...", "ok":true/false, ...}

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding  = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

function Write-B64Response([hashtable]$Obj) {
  $json = $Obj | ConvertTo-Json -Compress -Depth 8
  $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($json))
  [Console]::Out.WriteLine("B64:$b64")
  [Console]::Out.Flush()
}

function Clean-WordText([string]$Text) {
  if ($null -eq $Text) { return '' }
  # Strip Word table cell marker (\a) and normalize \r to \n
  $s = $Text -replace "`a", ""
  $s = $s -replace "`r`n", "`n"
  $s = $s -replace "`r", "`n"
  return $s.TrimEnd("`n")
}

function Normalize-WriteText([string]$Text) {
  if ($null -eq $Text) { return '' }
  $s = $Text -replace "`r`n", "`r"
  $s = $s -replace "`n", "`r"
  return $s
}

function Invoke-WithRetry([scriptblock]$Action, [int]$MaxRetries = 3, [int]$DelayMs = 160) {
  for ($attempt = 1; $attempt -le $MaxRetries; $attempt++) {
    try {
      return (& $Action)
    } catch {
      $msg = $_.Exception.Message
      $isRetryable = ($msg -match 'RPC_E_CALL_REJECTED|0x80010001|0x8001010A|busy|被呼叫方拒绝')
      if ($isRetryable -and $attempt -lt $MaxRetries) {
        Start-Sleep -Milliseconds $DelayMs
        continue
      }
      throw
    }
  }
}

function Get-RunningWord {
  try {
    return [Runtime.InteropServices.Marshal]::GetActiveObject('Word.Application')
  } catch {
    return $null
  }
}

function Resolve-TargetDoc($Word, [string]$DocName) {
  if ($null -eq $Word) {
    throw '当前没有检测到正在运行的 Microsoft Word，请先用桌面版 Word 打开文档。'
  }
  if ($Word.Documents.Count -eq 0) {
    throw 'Microsoft Word 已打开，但当前没有任何打开的文档。'
  }
  if ($DocName -and $DocName.Trim().Length -gt 0) {
    $want = $DocName.Trim()
    foreach ($d in $Word.Documents) {
      if ($d.Name -eq $want -or $d.FullName -eq $want -or $d.Name -like "*$want*") {
        return $d
      }
    }
    throw "未找到名为「$want」的已打开 Word 文档。"
  }
  return $Word.ActiveDocument
}

function Get-SelectionParaBounds($Doc, $Sel) {
  $startIdx = 1
  $endIdx = 1
  try {
    if ($Sel.Start -gt 0) {
      $r1 = $Doc.Range(0, $Sel.Start)
      $startIdx = [Math]::Max(1, [int]$r1.Paragraphs.Count)
    }
    if ($Sel.End -gt 0) {
      $r2 = $Doc.Range(0, $Sel.End)
      $endIdx = [Math]::Max($startIdx, [int]$r2.Paragraphs.Count)
    } else {
      $endIdx = $startIdx
    }
  } catch {
    $startIdx = 1
    $endIdx = 1
  }
  return @{ start = $startIdx; end = $endIdx }
}

function Resolve-LocalWordPath([string]$FullName) {
  if (-not $FullName) { return '' }
  if (-not ($FullName -match '^https?://')) {
    return $FullName
  }
  try {
    $uri = [System.Uri]$FullName
    $seg = $uri.AbsolutePath.TrimStart('/')
    # OneDrive consumer URLs look like /<cid>/Folder/File.docx (with ^0 for &)
    $parts = $seg -split '/'
    if ($parts.Length -lt 2) { return '' }
    $relParts = $parts[1..($parts.Length - 1)] | ForEach-Object {
      $p = [System.Uri]::UnescapeDataString($_)
      $p = $p -replace '\^0', '&'
      $p = $p -replace '\^2', '#'
      $p = $p -replace '\^3', '%'
      $p = $p -replace '\^1', '^'
      $p
    }
    $relPath = $relParts -join '\'
    $roots = @($env:OneDrive, $env:OneDriveConsumer, $env:OneDriveCommercial, (Join-Path $env:USERPROFILE 'OneDrive')) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique
    foreach ($r in $roots) {
      $candidate = Join-Path $r $relPath
      if (Test-Path $candidate) { return $candidate }
      # SharePoint / Business URLs may have /personal/<user>/Documents/...
      if ($relParts.Length -gt 3 -and $relParts[2] -eq 'Documents') {
        $sub = ($relParts[3..($relParts.Length - 1)] -join '\')
        $cand2 = Join-Path $r $sub
        if (Test-Path $cand2) { return $cand2 }
      }
    }
  } catch {}
  return ''
}

function Get-WordStatusInternal($Word, [bool]$IncludeFullSelection = $false) {
  if ($null -eq $Word) {
    return @{
      running   = $false
      docCount  = 0
      activeDoc = $null
      selection = $null
      openDocs  = @()
    }
  }

  $docCount = 0
  try { $docCount = [int]$Word.Documents.Count } catch { $docCount = 0 }
  if ($docCount -le 0) {
    return @{
      running   = $true
      docCount  = 0
      activeDoc = $null
      selection = $null
      openDocs  = @()
    }
  }

  $openDocs = @()
  try {
    foreach ($d in $Word.Documents) {
      $openDocs += @{
        name           = [string]$d.Name
        fullName       = [string]$d.FullName
        saved          = [bool]$d.Saved
        trackRevisions = [bool]$d.TrackRevisions
      }
    }
  } catch {}

  $doc = $Word.ActiveDocument
  $paraCount = 0
  $wordCount = 0
  try { $paraCount = [int]$doc.Paragraphs.Count } catch {}
  try { $wordCount = [int]$doc.ComputeStatistics(0) } catch {
    try { $wordCount = [int]$doc.Words.Count } catch {}
  }

  $sel = $Word.Selection
  $rawSelText = ''
  try { $rawSelText = [string]$sel.Text } catch {}
  $cleanSel = Clean-WordText $rawSelText
  $hasSelection = ($sel.Start -ne $sel.End) -and ($cleanSel.Length -gt 0)
  $bounds = Get-SelectionParaBounds $doc $sel

  $preview = if ($cleanSel.Length -gt 120) { $cleanSel.Substring(0, 120) + '…' } else { $cleanSel }
  $selObj = @{
    hasSelection   = [bool]$hasSelection
    charCount      = [int]$cleanSel.Length
    textPreview    = $preview
    startParaIndex = [int]$bounds.start
    endParaIndex   = [int]$bounds.end
  }
  if ($IncludeFullSelection) {
    $maxLen = 6000
    $selObj['text'] = if ($cleanSel.Length -gt $maxLen) { $cleanSel.Substring(0, $maxLen) } else { $cleanSel }
    $selObj['truncated'] = ($cleanSel.Length -gt $maxLen)

    # Surrounding paragraphs for natural writing context (3 before, 3 after)
    $ctxBefore = @()
    $ctxAfter = @()
    $bStart = [Math]::Max(1, $bounds.start - 3)
    $bEnd = [Math]::Max(0, $bounds.start - 1)
    if ($bEnd -ge $bStart) {
      for ($i = $bStart; $i -le $bEnd; $i++) {
        try {
          $t = Clean-WordText ([string]$doc.Paragraphs.Item($i).Range.Text)
          if ($t.Length -gt 0) { $ctxBefore += @{ index = $i; text = $t } }
        } catch {}
      }
    }
    # Current cursor paragraph if no selection
    $curParaText = ''
    try {
      if ($bounds.start -ge 1 -and $bounds.start -le $paraCount) {
        $curParaText = Clean-WordText ([string]$doc.Paragraphs.Item($bounds.start).Range.Text)
      }
    } catch {}
    $selObj['cursorParagraphText'] = $curParaText

    $aStart = [Math]::Min($paraCount + 1, $bounds.end + 1)
    $aEnd = [Math]::Min($paraCount, $bounds.end + 3)
    if ($aEnd -ge $aStart) {
      for ($i = $aStart; $i -le $aEnd; $i++) {
        try {
          $t = Clean-WordText ([string]$doc.Paragraphs.Item($i).Range.Text)
          if ($t.Length -gt 0) { $ctxAfter += @{ index = $i; text = $t } }
        } catch {}
      }
    }
    $selObj['contextBefore'] = $ctxBefore
    $selObj['contextAfter'] = $ctxAfter
  }

  $docFullName = [string]$doc.FullName
  $localPath = Resolve-LocalWordPath $docFullName

  return @{
    running   = $true
    docCount  = $docCount
    activeDoc = @{
      name           = [string]$doc.Name
      fullName       = $docFullName
      localPath      = $localPath
      saved          = [bool]$doc.Saved
      trackRevisions = [bool]$doc.TrackRevisions
      paragraphCount = $paraCount
      wordCount      = $wordCount
    }
    selection = $selObj
    openDocs  = $openDocs
  }
}

function With-EditSession($Word, $Doc, [bool]$TrackChanges, [string]$RecordName, [scriptblock]$Body) {
  $prevTrack = [bool]$Doc.TrackRevisions
  $undoStarted = $false
  try {
    try {
      $Word.UndoRecord.StartCustomRecord($RecordName)
      $undoStarted = $true
    } catch {}

    if ($TrackChanges) {
      $Doc.TrackRevisions = $true
    } else {
      $Doc.TrackRevisions = $false
    }

    return (& $Body)
  } finally {
    try { $Doc.TrackRevisions = $prevTrack } catch {}
    if ($undoStarted) {
      try { $Word.UndoRecord.EndCustomRecord() } catch {}
    }
  }
}

function Handle-Action([string]$Action, $Params) {
  if ($Action -eq 'ping') {
    return @{ ok = $true; pong = $true; ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
  }

  $word = Get-RunningWord

  if ($Action -eq 'status') {
    $st = Invoke-WithRetry { Get-WordStatusInternal $word $false }
    $st['ok'] = $true
    return $st
  }

  if ($Action -eq 'snapshot') {
    $st = Invoke-WithRetry { Get-WordStatusInternal $word $true }
    $st['ok'] = $true
    return $st
  }

  $docName = if ($Params -and $Params.docName) { [string]$Params.docName } else { '' }
  $doc = Invoke-WithRetry { Resolve-TargetDoc $word $docName }

  switch ($Action) {
    'read_selection' {
      return Invoke-WithRetry {
        $st = Get-WordStatusInternal $word $true
        return @{
          ok        = $true
          activeDoc = $st.activeDoc
          selection = $st.selection
        }
      }
    }

    'read_document' {
      return Invoke-WithRetry {
        $total = [int]$doc.Paragraphs.Count
        $outlineOnly = [bool]($Params -and $Params.outlineOnly)
        $startPara = if ($Params -and $Params.startPara) { [int]$Params.startPara } else { 1 }
        $endPara   = if ($Params -and $Params.endPara) { [int]$Params.endPara } else { [Math]::Min($total, $startPara + 49) }

        if ($startPara -lt 1) { $startPara = 1 }
        if ($endPara -gt $total) { $endPara = $total }
        if (-not $outlineOnly -and ($endPara - $startPara) -gt 120) {
          $endPara = $startPara + 120
        }

        $items = @()
        if ($outlineOnly) {
          for ($i = 1; $i -le $total; $i++) {
            $p = $doc.Paragraphs.Item($i)
            $lvl = 10
            try { $lvl = [int]$p.OutlineLevel } catch {}
            $styleName = ''
            try { $styleName = [string]$p.Style.NameLocal } catch {}
            if ($lvl -le 6 -or $styleName -match 'Heading|标题') {
              $txt = Clean-WordText ([string]$p.Range.Text)
              if ($txt.Length -gt 0) {
                $items += @{ index = $i; level = $lvl; style = $styleName; text = $txt }
              }
            }
          }
        } else {
          for ($i = $startPara; $i -le $endPara; $i++) {
            $p = $doc.Paragraphs.Item($i)
            $styleName = ''
            try { $styleName = [string]$p.Style.NameLocal } catch {}
            $txt = Clean-WordText ([string]$p.Range.Text)
            $items += @{ index = $i; style = $styleName; text = $txt }
          }
        }

        return @{
          ok              = $true
          docName         = [string]$doc.Name
          totalParagraphs = $total
          startPara       = $startPara
          endPara         = $endPara
          outlineOnly     = $outlineOnly
          paragraphs      = $items
        }
      }
    }

    'replace_selection' {
      $newText = if ($null -ne $Params.text) { [string]$Params.text } else { '' }
      $track = if ($null -ne $Params.trackChanges) { [bool]$Params.trackChanges } else { $true }
      return Invoke-WithRetry {
        $sel = $word.Selection
        $origText = Clean-WordText ([string]$sel.Text)
        if ($sel.Start -eq $sel.End) {
          return @{ ok = $false; error = '当前 Word 中没有选中任何文本。你可以先选中文字，或使用 word_insert_at_cursor / word_edit_paragraph。' }
        }
        $normalized = Normalize-WriteText $newText
        With-EditSession $word $doc $track '极其猫改写选区' {
          $rng = $sel.Range.Duplicate
          if ($rng.Text.EndsWith("`r") -and -not $normalized.EndsWith("`r")) {
            if ($rng.End -gt $rng.Start) { $rng.End = $rng.End - 1 }
          }
          $rng.Text = $normalized
        } | Out-Null
        return @{
          ok            = $true
          docName       = [string]$doc.Name
          trackChanges  = $track
          replacedChars = $origText.Length
          newChars      = $newText.Length
          preview       = if ($newText.Length -gt 100) { $newText.Substring(0, 100) + '…' } else { $newText }
        }
      }
    }

    'insert_at_cursor' {
      $text = if ($null -ne $Params.text) { [string]$Params.text } else { '' }
      $pos = if ($Params -and $Params.position) { [string]$Params.position } else { 'after' }
      $track = if ($null -ne $Params.trackChanges) { [bool]$Params.trackChanges } else { $true }
      return Invoke-WithRetry {
        $sel = $word.Selection
        $normalized = Normalize-WriteText $text
        With-EditSession $word $doc $track '极其猫光标插入' {
          if ($pos -eq 'before') {
            $sel.Collapse(1) # wdCollapseStart
          } elseif ($pos -eq 'after') {
            $sel.Collapse(0) # wdCollapseEnd
          }
          $sel.Text = $normalized
          $sel.Collapse(0)
        } | Out-Null
        return @{
          ok           = $true
          docName      = [string]$doc.Name
          trackChanges = $track
          insertedChars = $text.Length
        }
      }
    }

    'edit_paragraph' {
      $idx = [int]$Params.index
      $mode = if ($Params -and $Params.mode) { [string]$Params.mode } else { 'replace' }
      $text = if ($null -ne $Params.text) { [string]$Params.text } else { '' }
      $track = if ($null -ne $Params.trackChanges) { [bool]$Params.trackChanges } else { $true }
      return Invoke-WithRetry {
        $total = [int]$doc.Paragraphs.Count
        if ($idx -lt 1 -or $idx -gt $total) {
          throw "段落序号 $idx 超出范围（文档共 $total 段）。"
        }
        $normalized = Normalize-WriteText $text
        With-EditSession $word $doc $track "极其猫编辑第${idx}段" {
          $p = $doc.Paragraphs.Item($idx)
          $rng = $p.Range.Duplicate
          if ($mode -eq 'replace') {
            if ($rng.End -gt $rng.Start) { $rng.End = $rng.End - 1 }
            $rng.Text = $normalized
          } elseif ($mode -eq 'insert_after') {
            if ($rng.End -gt $rng.Start) {
              $ins = $doc.Range($rng.End - 1, $rng.End - 1)
              $ins.Text = "`r" + $normalized
            } else {
              $rng.InsertAfter("`r" + $normalized)
            }
          } elseif ($mode -eq 'insert_before') {
            $ins = $doc.Range($rng.Start, $rng.Start)
            $ins.Text = $normalized + "`r"
          } elseif ($mode -eq 'delete') {
            $rng.Delete() | Out-Null
          } else {
            throw "不支持的编辑模式：$mode"
          }
        } | Out-Null
        return @{
          ok              = $true
          docName         = [string]$doc.Name
          paragraphIndex  = $idx
          mode            = $mode
          trackChanges    = $track
          totalParagraphs = [int]$doc.Paragraphs.Count
        }
      }
    }

    'find_replace' {
      $findText = if ($null -ne $Params.findText) { [string]$Params.findText } else { '' }
      $replaceText = if ($null -ne $Params.replaceText) { [string]$Params.replaceText } else { '' }
      $matchAll = [bool]($Params -and $Params.matchAll)
      $matchCase = [bool]($Params -and $Params.matchCase)
      $track = if ($null -ne $Params.trackChanges) { [bool]$Params.trackChanges } else { $true }
      if (-not $findText) {
        return @{ ok = $false; error = 'findText 不能为空。' }
      }
      return Invoke-WithRetry {
        $normFind = Normalize-WriteText $findText
        $normRepl = Normalize-WriteText $replaceText
        $count = 0
        With-EditSession $word $doc $track '极其猫查找替换' {
          $searchRng = $doc.Content.Duplicate
          $searchRng.Find.ClearFormatting()
          $searchRng.Find.Text = $normFind
          $searchRng.Find.MatchCase = $matchCase
          $searchRng.Find.MatchWholeWord = $false
          $searchRng.Find.MatchWildcards = $false
          $searchRng.Find.Forward = $true
          $searchRng.Find.Wrap = 0 # wdFindStop

          $guard = 0
          while ($searchRng.Find.Execute() -and $guard -lt 500) {
            $guard++
            $foundEnd = $searchRng.End
            $searchRng.Text = $normRepl
            $count++
            if (-not $matchAll) { break }
            $nextStart = $searchRng.End
            $docEnd = $doc.Content.End
            if ($nextStart -ge $docEnd) { break }
            $searchRng = $doc.Range($nextStart, $docEnd)
            $searchRng.Find.ClearFormatting()
            $searchRng.Find.Text = $normFind
            $searchRng.Find.MatchCase = $matchCase
            $searchRng.Find.MatchWholeWord = $false
            $searchRng.Find.MatchWildcards = $false
            $searchRng.Find.Forward = $true
            $searchRng.Find.Wrap = 0
          }
        } | Out-Null
        return @{
          ok           = $true
          docName      = [string]$doc.Name
          replacedCount = $count
          trackChanges = $track
        }
      }
    }

    'add_comment' {
      $commentText = if ($null -ne $Params.text) { [string]$Params.text } else { '' }
      $target = if ($Params -and $Params.target) { [string]$Params.target } else { 'selection' }
      if (-not $commentText.Trim()) {
        return @{ ok = $false; error = '批注内容不能为空。' }
      }
      return Invoke-WithRetry {
        $targetRng = $null
        if ($target -eq 'paragraph' -and $Params.paragraphIndex) {
          $pIdx = [int]$Params.paragraphIndex
          if ($pIdx -lt 1 -or $pIdx -gt $doc.Paragraphs.Count) {
            throw "段落序号 $pIdx 超出范围。"
          }
          $targetRng = $doc.Paragraphs.Item($pIdx).Range.Duplicate
          if ($targetRng.End -gt $targetRng.Start) { $targetRng.End = $targetRng.End - 1 }
        } elseif ($target -eq 'find' -and $Params.findText) {
          $sr = $doc.Content.Duplicate
          $sr.Find.ClearFormatting()
          $sr.Find.Text = Normalize-WriteText ([string]$Params.findText)
          $sr.Find.Forward = $true
          $sr.Find.Wrap = 0
          if (-not $sr.Find.Execute()) {
            throw "在文档中未找到要批注的文本片段。"
          }
          $targetRng = $sr
        } else {
          $sel = $word.Selection
          if ($sel.Start -ne $sel.End) {
            $targetRng = $sel.Range.Duplicate
          } else {
            $bounds = Get-SelectionParaBounds $doc $sel
            $targetRng = $doc.Paragraphs.Item($bounds.start).Range.Duplicate
            if ($targetRng.End -gt $targetRng.Start) { $targetRng.End = $targetRng.End - 1 }
          }
        }

        $doc.Comments.Add($targetRng, $commentText) | Out-Null
        return @{
          ok            = $true
          docName       = [string]$doc.Name
          totalComments = [int]$doc.Comments.Count
          scopePreview  = (Clean-WordText ([string]$targetRng.Text))
        }
      }
    }

    'list_comments' {
      return Invoke-WithRetry {
        $list = @()
        $idx = 0
        foreach ($c in $doc.Comments) {
          $idx++
          $scope = ''
          try { $scope = Clean-WordText ([string]$c.Scope.Text) } catch {}
          $cText = ''
          try { $cText = Clean-WordText ([string]$c.Range.Text) } catch {}
          $cDate = ''
          try { $cDate = $c.Date.ToString('yyyy-MM-dd HH:mm') } catch {}
          $list += @{
            index     = $idx
            author    = [string]$c.Author
            date      = $cDate
            scopeText = if ($scope.Length -gt 120) { $scope.Substring(0, 120) + '…' } else { $scope }
            text      = $cText
          }
        }
        return @{
          ok       = $true
          docName  = [string]$doc.Name
          comments = $list
        }
      }
    }

    'toggle_track_changes' {
      return Invoke-WithRetry {
        if ($null -ne $Params.enabled) {
          $doc.TrackRevisions = [bool]$Params.enabled
        }
        if ($Params -and $Params.acceptAll) {
          $doc.AcceptAllRevisions()
        } elseif ($Params -and $Params.rejectAll) {
          $doc.RejectAllRevisions()
        }
        return @{
          ok             = $true
          docName        = [string]$doc.Name
          trackRevisions = [bool]$doc.TrackRevisions
        }
      }
    }

    'save_document' {
      return Invoke-WithRetry {
        if (-not $doc.Path) {
          return @{ ok = $false; error = '该文档尚未首次另存为磁盘文件，请在 Word 中手动选择保存路径。' }
        }
        $doc.Save()
        return @{
          ok       = $true
          docName  = [string]$doc.Name
          fullName = [string]$doc.FullName
          saved    = [bool]$doc.Saved
        }
      }
    }

    default {
      return @{ ok = $false; error = "未知操作：$Action" }
    }
  }
}

# Signal ready
Write-B64Response @{ ready = $true; pid = $PID }

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $trimmed = $line.Trim()
  if (-not $trimmed) { continue }

  $reqId = ''
  try {
    $rawJson = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($trimmed))
    $req = $rawJson | ConvertFrom-Json
    $reqId = if ($req.id) { [string]$req.id } else { '' }
    $action = if ($req.action) { [string]$req.action } else { '' }
    $params = $req.params

    if ($action -eq 'exit') {
      Write-B64Response @{ id = $reqId; ok = $true; exiting = $true }
      break
    }

    $result = Handle-Action $action $params
    $result['id'] = $reqId
    Write-B64Response $result
  } catch {
    $errMsg = if ($_.Exception -and $_.Exception.Message) { $_.Exception.Message } else { [string]$_ }
    Write-B64Response @{
      id    = $reqId
      ok    = $false
      error = $errMsg
    }
  }
}
