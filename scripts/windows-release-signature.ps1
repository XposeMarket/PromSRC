param([Parameter(Mandatory)][string]$FilePath, [switch]$VerifyOnly)
$ErrorActionPreference = 'Stop'
if (-not $env:WINDOWS_SIGNING_PUBLISHER) { throw 'Missing WINDOWS_SIGNING_PUBLISHER.' }
if (-not $VerifyOnly) {
  Import-Module TrustedSigning -RequiredVersion 0.4.1
  $options = @{
    Endpoint = $env:AZURE_SIGNING_ENDPOINT
    CodeSigningAccountName = $env:AZURE_SIGNING_ACCOUNT
    CertificateProfileName = $env:AZURE_CERTIFICATE_PROFILE
    Files = $FilePath
    FileDigest = 'SHA256'
    TimestampRfc3161 = 'http://timestamp.acs.microsoft.com'
    TimestampDigest = 'SHA256'
  }
  Invoke-TrustedSigning @options | Out-Null
}
$signature = Get-AuthenticodeSignature -LiteralPath $FilePath
if ($signature.Status -ne 'Valid' -or -not $signature.TimeStamperCertificate -or
    $signature.SignerCertificate.Subject -ne $env:WINDOWS_SIGNING_PUBLISHER) {
  throw "Expected a valid timestamped release signature from the configured publisher on $FilePath."
}
