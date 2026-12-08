<#
  Sincroniza as entradas de mercadoria do ERP com o sistema de compras.

  Roda NO SERVIDOR 210 (W19-APLICACAO), com a conta compras.fb (só leitura na pasta),
  pelo Agendador de Tarefas: de hora em hora às :05, das 07:05 às 19:05, segunda a sexta.

  Lê C:\Integracoes\ComprasERP\entradas_mercadoria.json (gerado pela Central de Automações)
  e envia o arquivo inteiro para a função sync_entradas_erp no Supabase. O arquivo não é
  gravado, movido nem apagado: só lido para a memória.

  Configuração: sync-entradas-erp.config.json na mesma pasta deste script:
    { "supabaseUrl": "https://....supabase.co", "supabaseKey": "<chave anon>", "segredo": "<segredo>" }
  O segredo NÃO vai para o GitHub (o repositório é público).

  Regras do documento da integração (Fernando, 04/12/2026):
   - layout diferente de 1: não importa
   - erro ao ler o JSON: não importa, tenta na próxima hora
   - gerado_em com mais de 2 h em dia útil 08–19 h: integração parada -> registra no log
#>
param([string]$Arquivo = 'C:\Integracoes\ComprasERP\entradas_mercadoria.json')
$ErrorActionPreference = 'Stop'
$arquivo = $Arquivo
$dir     = Split-Path -Parent $MyInvocation.MyCommand.Path
$log     = Join-Path $dir 'sync-entradas-erp.log'
function Log($msg) { "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  $msg" | Out-File -FilePath $log -Append -Encoding utf8 }

try {
  $cfg = Get-Content (Join-Path $dir 'sync-entradas-erp.config.json') -Raw | ConvertFrom-Json

  # Lê o arquivo (até 3 tentativas: pode pegar o instante da troca)
  $texto = $null
  for ($i = 1; $i -le 3; $i++) {
    try { $texto = [System.IO.File]::ReadAllText($arquivo); $null = $texto | ConvertFrom-Json; break }
    catch { if ($i -eq 3) { throw "erro ao ler o JSON: $($_.Exception.Message)" }; Start-Sleep -Seconds 10 }
  }
  $json = $texto | ConvertFrom-Json
  if ($json.layout -ne 1) { Log "layout $($json.layout) diferente de 1 - nao importado. Falar com o Fernando."; exit 2 }

  $gerado = [datetime]::ParseExact($json.gerado_em, 'yyyy-MM-dd HH:mm:ss', $null)
  $agora  = Get-Date
  if ($agora.DayOfWeek -ne 'Saturday' -and $agora.DayOfWeek -ne 'Sunday' -and $agora.Hour -ge 8 -and $agora.Hour -lt 19 -and ($agora - $gerado).TotalHours -gt 2) {
    Log "AVISO: arquivo gerado em $($json.gerado_em) (mais de 2 h). Atualizacao parada? Avisar o Fernando."
  }
  if ($json.notas_com_erro.Count -gt 0) { Log "notas_com_erro: $($json.notas_com_erro -join ',')" }

  # Envia o arquivo como veio (texto JSON), sem reserializar
  $corpo = '{"p_segredo":' + (ConvertTo-Json $cfg.segredo) + ',"p_arquivo":' + $texto + '}'
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($corpo)
  $resp = Invoke-RestMethod -Method Post -Uri "$($cfg.supabaseUrl)/rest/v1/rpc/sync_entradas_erp" `
    -Headers @{ apikey = $cfg.supabaseKey; Authorization = "Bearer $($cfg.supabaseKey)" } `
    -ContentType 'application/json; charset=utf-8' -Body $bytes -TimeoutSec 60
  Log "ok: gerado_em $($json.gerado_em), $($json.total_notas) notas, gravadas $($resp.gravadas), canceladas $($resp.canceladas)"
  exit 0
}
catch {
  Log "ERRO: $($_.Exception.Message)"
  exit 1
}
