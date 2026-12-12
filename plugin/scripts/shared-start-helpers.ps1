function Get-SharedReadiness($Settings, $Wechat) {
    if (-not $Settings) { return 'waiting' }
    if (-not $Settings.sharedDesktop) { return 'independent' }
    if (-not $Settings.PSObject.Properties['backendReady'] -or -not $Settings.backendReady) { return 'waiting' }
    if (-not $Wechat) { return 'unavailable' }
    if ($Wechat.connected -or ($Wechat.PSObject.Properties['bots'] -and @($Wechat.bots | Where-Object { $_.connected }).Count -gt 0)) { return 'ready' }
    if ($Wechat.PSObject.Properties['bots'] -and @($Wechat.bots).Count -gt 0) { return 'offline' }
    if ($Wechat.loggedIn) { return 'offline' }
    return 'login'
}

function Test-OtherWeixinService($Processes) {
    foreach ($item in $Processes) {
        if ($item.CommandLine -match '(?:^|[\s"\\/])run-weixin-service\.mjs(?:["\s]|$)|(?:^|\s)"?weixin"?\s+"?serve"?(?:\s|$)') { return $true }
    }
    return $false
}

function Test-PluginWechatEnabled($Settings) {
    if (-not $Settings.PSObject.Properties['wechat']) { return $true }
    $option = $Settings.wechat
    if ($option -is [bool]) { return $option }
    return $null -ne $option -and (-not $option.PSObject.Properties['enabled'] -or $option.enabled -ne $false)
}
