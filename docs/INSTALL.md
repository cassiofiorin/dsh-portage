# dsh-portage — instalação e configuração (instrução auto-executável)

> Este arquivo é uma **instrução para o agente DSH**. Ao ler este documento, execute os passos
> abaixo na ordem, sem pedir confirmação a cada passo (a política de aprovação da sessão já
> autoriza a construção/instalação). Pare e reporte apenas se um passo falhar de forma irrecuperável.
> Responda ao autor em português do Brasil, direto.

Objetivo: deixar o `dsh-portage` v2 instalado e operando **automaticamente** — exportar o home ao
fechar e importar o arquivo estrangeiro mais recente ao abrir, sincronizando o contexto entre as
máquinas Linux e Windows que compartilham o mesmo drive.

---

## Passo 0 — Pré-requisitos (verificar, não instalar)

- DSH ≥ `0.3.0-rc.2` (o runtime do host já fornece Node ≥ 24 com zstd).
- O pacote do plugin está em: `/run/media/system/Cassio_Arquivos/Amplia/dsh-portage`
  (no Windows, o mesmo drive é `J:\Amplia\dsh-portage`).
- Não há dependências externas: o plugin usa apenas builtins do Node e `./lib`.

## Passo 1 — Instalar o bundle no perfil

Use a ferramenta `plugin_manager`:

1. `plugin_manager({ action: "list_bundles" })` — confirme se `dsh-portage` já aparece.
2. Se já estiver instalado em versão anterior, remova antes:
   `plugin_manager({ action: "remove_bundle", target: "dsh-portage" })`.
3. Instale a partir do diretório local (spec `link:`):
   `plugin_manager({ action: "install_bundle", target: "link:/run/media/system/Cassio_Arquivos/Amplia/dsh-portage" })`.
   - No Windows use `target: "link:J:\\Amplia\\dsh-portage"`.
   - Se o resultado trouxer `pendingBuilds`, aprove os scripts listados e repita com
     `approvedBuilds: [<nomes>]` (este pacote não tem scripts de build; normalmente vazio).
4. Confirme que o campo `application` do resultado é `applied`. Se trouxer `nextStep`, siga-o
   (em geral reiniciar o perfil / recarregar a página).

> Alternativa manual (se `plugin_manager` não estiver disponível): adicione
> `"dsh-portage": "link:/run/media/system/Cassio_Arquivos/Amplia/dsh-portage"` em
> `dependencies` do `package.json` do perfil (`<DSH_HOME>/profiles/desktop/package.json`) e garanta
> que o `cordis.patch.yml` do perfil insere a linha `{ id: dsh-portage, name: dsh-portage }`.
> O bundle já traz seu próprio `cordis.patch.yml`; a instalação via `plugin_manager` cuida disso.

## Passo 2 — Configurar o mapa de workspaces por máquina

O mapa é **por máquina** (cada SO tem seu próprio `<DSH_HOME>`). Crie/edite
`<DSH_HOME>/portage-config.json`. O `exportDir` padrão já aponta para a pasta compartilhada
`portage-exports/` ao lado do plugin (no drive comum), então normalmente só o `map` precisa ser
definido.

**Linux** (`/home/cassio/.dsh/portage-config.json`):

```json
{
  "map": [
    { "from": "J:\\Amplia", "to": "/run/media/system/Cassio_Arquivos/Amplia" }
  ],
  "autoImportOverwrite": true
}
```

**Windows** (`%USERPROFILE%\.dsh\portage-config.json`):

```json
{
  "map": [
    { "from": "/run/media/system/Cassio_Arquivos/Amplia", "to": "J:\\Amplia" }
  ],
  "autoImportOverwrite": true
}
```

Campos opcionais (defaults entre parênteses): `autoExport` (true), `autoImport` (true),
`exportDir` (`<plugin>/portage-exports`), `importDir` (= exportDir), `keep` (2),
`exportIntervalMs` (0 = só ao fechar), `importDelayMs` (2000), `workspaces` ([] = todos),
`defaultWorkspace` (""), `includeCredentials` (false), `includeRewind` (false).

> Os diretórios de destino do `map` devem **existir** na máquina local (o `workspaceRegistry.create`
> exige diretório existente). `J:\Amplia` e `/run/media/system/Cassio_Arquivos/Amplia` já existem.

## Passo 3 — Verificar

1. Recarregue a página do GUI (ou reinicie o perfil) para o plugin montar.
2. `portage_sync({ direction: "both" })` — deve retornar `export` (skipped ou outFile) e `import`
   (action none/imported). Na primeira execução em uma máquina nova, o import traz as sessões da
   outra máquina; nas seguintes, `already-synced` / `own-export` / `unchanged` (no-op).
3. Confirme as quatro tools registradas: `portage_export`, `portage_inspect`, `portage_import`,
   `portage_sync`.

## Comportamento automático (já ativo após instalar)

- **Ao fechar** o DSH: exporta para `portage-exports/portage-<timestamp>.zip` (par rotativo
  atual + anterior; o terceiro mais antigo é removido). Pula se nada mudou.
- **Ao abrir** (após ~2 s): importa o arquivo estrangeiro mais recente, reescrevendo o `cwd` das
  sessões pelo `map` local e anexando via `workspaceRegistry`. Pula arquivo próprio ou já sincronizado.
- **Idempotente**: reabrir na mesma máquina sem mudanças = nenhum trabalho extra.

## Solução de problemas

- Import não anexa sessões: verifique se o diretório de destino do `map` existe e se o `cwd`
  reescrito resolve para o mesmo caminho canônico do workspace (realpath).
- `pendingBundles` no resultado do import: instale-os com `plugin_manager install_bundle`.
- Nada é exportado ao fechar: confirme `autoExport: true` e que o fechamento é gracioso (o disposer
  roda no dispose awaited do Cordis; kill abrupto não dispara — use `exportIntervalMs` se precisar).
