# LPPharma — Gerador de Sites para Farmácias

Sistema completo para geração e publicação de landing pages profissionais para farmácias.

---

## Início rápido

```bash
# 1. Configure as variáveis de ambiente
cp .env.example .env
# Edite o .env com seus tokens (ver seção abaixo)

# 2. Suba os serviços
docker-compose up --build

# 3. Acesse o painel
http://localhost:3000
```

---

## Configuração do .env

```env
# Deploy automático
NETLIFY_TOKEN=nfp_...

# DNS automático (conta Cloudflare da LPPharma)
CF_TOKEN=...        # Token com permissão Zone:Edit + DNS:Edit
CF_ACCOUNT=...      # Account ID da sua conta Cloudflare
```

### Como obter o CF_TOKEN
1. Acesse dash.cloudflare.com → My Profile → API Tokens
2. "Create Token" → "Edit zone DNS" (template)
3. Em "Zone Resources" selecione "All zones"
4. Copie o token gerado

### Como obter o CF_ACCOUNT
Acesse qualquer domínio no Cloudflare → barra lateral direita → "Account ID"

---

## Fluxo de uso

```
1. CNPJ ──► Receita Federal ──► dados preenchidos automaticamente
2. Logo + Cores ──► identidade visual do cliente
3. Lojas + Dados regulatórios (opcional)
4. Gerar site ──► preview ao vivo
5. Publicar ──► site no ar em segundos
6. DNS ──► domínio do cliente configurado automaticamente
```

## Fluxo de DNS (automático via Cloudflare)

```
Você clica "Preparar Domínio"
       ↓
Sistema adiciona o domínio à conta Cloudflare da LPPharma
       ↓
Sistema exibe os 2 nameservers Cloudflare
       ↓
Cliente troca os nameservers no registrador (1 vez, ~5 min)
       ↓
Você clica "Verificar Propagação"
       ↓
Sistema configura CNAME + A records automaticamente
       ↓
Domínio ativo com HTTPS em até 24h
```

---

## Estrutura

```
farma-builder/
├── .env.example
├── docker-compose.yml
├── backend/
│   ├── server.js       ← API (CNPJ, geração, deploy, DNS)
│   ├── package.json
│   └── Dockerfile
└── frontend/
    ├── src/index.html       ← Fonte editável do painel
    ├── build-pipeline.js    ← Ofuscação automática no build
    ├── nginx.conf
    └── Dockerfile           ← Multi-stage: build + nginx
```

---

## Segurança

O código do painel é ofuscado automaticamente durante o build Docker:
- Funções renomeadas para identificadores hexadecimais
- Strings criptografadas (RC4 + Base64)
- Control-flow flattening + dead code injection
- Tokens nunca expostos no frontend
- Headers de servidor removidos (X-Powered-By, Server)
