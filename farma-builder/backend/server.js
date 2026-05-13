require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const axios = require('axios');
const archiver = require('archiver');
const fs = require('fs-extra');
const path = require('path');
const crypto = require('crypto');

// ── New platform routes ───────────────────────────────────────────
const authRoutes    = require('./routes/auth');
const clientRoutes  = require('./routes/clients');
const domainRoutes  = require('./routes/domains');
const billingRoutes = require('./routes/billing');

const app = express();

// ── Security: hide server fingerprint ─────────────────────────
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.removeHeader('X-Powered-By');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});

const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json({ limit: '20mb' }));

// ── Platform API routes ───────────────────────────────────────────
app.use('/api/auth',    authRoutes);
app.use('/api/clients', clientRoutes);
app.use('/api/domains', domainRoutes);
app.use('/api/billing', billingRoutes);
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
app.use('/generated', express.static(path.join(__dirname, 'generated')));

// Multer para upload de logo
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(__dirname, 'uploads');
    fs.ensureDirSync(dir);
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `logo-${Date.now()}${ext}`);
  }
});
const upload = multer({ storage, limits: { fileSize: 5 * 1024 * 1024 } });

// ─────────────────────────────────────────────
// ROTA: Consultar CNPJ
// ─────────────────────────────────────────────
app.get('/api/cnpj/:cnpj', async (req, res) => {
  const cnpj = req.params.cnpj.replace(/\D/g, '');

  if (cnpj.length !== 14) {
    return res.status(400).json({ error: 'CNPJ inválido. Deve conter 14 dígitos.' });
  }

  try {
    const response = await axios.get(`https://brasilapi.com.br/api/cnpj/v1/${cnpj}`, {
      timeout: 10000
    });

    const data = response.data;

    const result = {
      cnpj: data.cnpj,
      razao_social: data.razao_social || '',
      nome_fantasia: data.nome_fantasia || data.razao_social || '',
      logradouro: data.logradouro || '',
      numero: data.numero || '',
      complemento: data.complemento || '',
      bairro: data.bairro || '',
      municipio: data.municipio || '',
      uf: data.uf || '',
      cep: data.cep || '',
      telefone: data.ddd_telefone_1 ? formatPhone(data.ddd_telefone_1) : '',
      email: data.email || '',
      situacao_cadastral: data.descricao_situacao_cadastral || '',
      atividade_principal: data.cnae_fiscal_descricao || '',
      endereco_completo: buildAddress(data)
    };

    res.json(result);
  } catch (err) {
    if (err.response && err.response.status === 404) {
      return res.status(404).json({ error: 'CNPJ não encontrado na Receita Federal.' });
    }
    res.status(500).json({ error: 'Erro ao consultar CNPJ. Tente novamente.' });
  }
});

function formatPhone(raw) {
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 11) return `(${digits.slice(0,2)}) ${digits.slice(2,7)}-${digits.slice(7)}`;
  if (digits.length === 10) return `(${digits.slice(0,2)}) ${digits.slice(2,6)}-${digits.slice(6)}`;
  return raw;
}

function buildAddress(data) {
  const parts = [
    data.logradouro,
    data.numero,
    data.complemento,
    data.bairro,
    `CEP: ${(data.cep || '').replace(/(\d{5})(\d{3})/, '$1-$2')}`,
    `${data.municipio} – ${data.uf}`
  ].filter(Boolean);
  return parts.join(', ');
}

// ─────────────────────────────────────────────
// ROTA: Upload de logo
// ─────────────────────────────────────────────
app.post('/api/upload-logo', upload.single('logo'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Nenhum arquivo enviado.' });

  const publicUrl = `/uploads/${req.file.filename}`;
  res.json({ url: publicUrl, filename: req.file.filename });
});

// ─────────────────────────────────────────────
// ROTA: Gerar site
// ─────────────────────────────────────────────
app.post('/api/generate', async (req, res) => {
  const { cnpjData, config } = req.body;

  if (!cnpjData || !config) {
    return res.status(400).json({ error: 'Dados insuficientes para gerar o site.' });
  }

  try {
    const siteId = crypto.randomUUID();
    const outDir = path.join(__dirname, 'generated', siteId);
    await fs.ensureDir(outDir);

    // Copiar logo se existir
    let logoHtml = '';
    if (config.logoUrl) {
      const logoFilename = path.basename(config.logoUrl);
      const srcLogo = path.join(__dirname, 'uploads', logoFilename);
      const dstLogo = path.join(outDir, 'logo' + path.extname(logoFilename));
      if (await fs.pathExists(srcLogo)) {
        await fs.copy(srcLogo, dstLogo);
        logoHtml = `<img src="./logo${path.extname(logoFilename)}" alt="${config.nomeFantasia}" class="logo__img" />`;
      }
    }

    const html = generateHTML({ cnpjData, config, logoHtml });

    await fs.writeFile(path.join(outDir, 'index.html'), html, 'utf8');

    // Criar ZIP para download
    const zipPath = path.join(__dirname, 'generated', `${siteId}.zip`);
    await createZip(outDir, zipPath);

    res.json({
      siteId,
      previewUrl: `/generated/${siteId}/index.html`,
      downloadUrl: `/generated/${siteId}.zip`
    });
  } catch (err) {
    console.error('Erro ao gerar site:', err);
    res.status(500).json({ error: 'Erro ao gerar o site.' });
  }
});

// ─────────────────────────────────────────────
// ROTA: Deploy no Netlify
// ─────────────────────────────────────────────
// Token fixo — não exposto ao frontend
const NETLIFY_TOKEN = process.env.NETLIFY_TOKEN || 'nfp_iz96DYv3NTTS5shK28yjX959PP1ezizfb5a1';

app.post('/api/deploy', async (req, res) => {
  const { siteId, siteName, customDomain } = req.body;
  const netlifyToken = NETLIFY_TOKEN;

  if (!siteId) {
    return res.status(400).json({ error: 'siteId é obrigatório.' });
  }

  const siteDir = path.join(__dirname, 'generated', siteId);
  if (!await fs.pathExists(siteDir)) {
    return res.status(404).json({ error: 'Site gerado não encontrado.' });
  }

  try {
    // 1. Criar site no Netlify
    const createRes = await axios.post(
      'https://api.netlify.com/api/v1/sites',
      { name: siteName || `farma-${siteId.slice(0, 8)}` },
      { headers: { Authorization: `Bearer ${netlifyToken}`, 'Content-Type': 'application/json' } }
    );
    const netlifysite = createRes.data;

    // 2. Fazer deploy via ZIP
    const zipPath = path.join(__dirname, 'generated', `${siteId}.zip`);
    const zipBuffer = await fs.readFile(zipPath);

    const deployRes = await axios.post(
      `https://api.netlify.com/api/v1/sites/${netlifysite.id}/deploys`,
      zipBuffer,
      {
        headers: {
          Authorization: `Bearer ${netlifyToken}`,
          'Content-Type': 'application/zip'
        },
        maxBodyLength: Infinity
      }
    );

    const deploy = deployRes.data;

    // 3. Configurar domínio customizado (opcional)
    let domainResult = null;
    if (customDomain) {
      try {
        await axios.post(
          `https://api.netlify.com/api/v1/sites/${netlifysite.id}/domain_aliases`,
          { domain: customDomain },
          { headers: { Authorization: `Bearer ${netlifyToken}` } }
        );
        domainResult = customDomain;
      } catch (domErr) {
        console.warn('Aviso: não foi possível configurar domínio customizado:', domErr.message);
      }
    }

    res.json({
      success: true,
      netlify_site_id: netlifysite.id,
      netlify_url: netlifysite.ssl_url || netlifysite.url,
      deploy_id: deploy.id,
      custom_domain: domainResult,
      admin_url: netlifysite.admin_url
    });

  } catch (err) {
    console.error('Erro no deploy:', err.response?.data || err.message);
    res.status(500).json({
      error: 'Erro ao fazer deploy no Netlify.',
      detail: err.response?.data?.message || err.message
    });
  }
});

// ─────────────────────────────────────────────
// Criar ZIP do site gerado
// ─────────────────────────────────────────────
function createZip(srcDir, destZip) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(destZip);
    const archive = archiver('zip', { zlib: { level: 9 } });
    output.on('close', resolve);
    archive.on('error', reject);
    archive.pipe(output);
    archive.directory(srcDir, false);
    archive.finalize();
  });
}

// ─────────────────────────────────────────────
// Gerador de HTML
// ─────────────────────────────────────────────
function generateHTML({ cnpjData, config, logoHtml }) {
  const {
    primary = '#1a7a4a',
    dark = '#0f4f2f',
    accent = '#e8f95e',
    warm = '#f7f3ee',
    danger = '#d63a2f'
  } = config.colors || {};

  const nome = config.nomeFantasia || cnpjData.nome_fantasia || cnpjData.razao_social || 'Farmácia';
  const slogan = config.slogan || `${nome} — Cuidando de você!`;
  const telefone = config.telefone || cnpjData.telefone || '';
  const email = config.email || cnpjData.email || '';
  const whatsapp = config.whatsapp || '';
  const horario = config.horario || 'Seg. à Sex.: 07h às 22h | Sáb. e Dom.: 08h às 20h';
  const farmaceutico = config.farmaceutico || '';
  const crf = config.crf || '';
  const alvara = config.alvara || '';
  const afe = config.afe || '';
  const sac = config.sac || email;

  const lojas = config.lojas || [];
  const hasLojas = lojas.length > 0;

  const cnpjFormatado = cnpjData.cnpj
    ? cnpjData.cnpj.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, '$1.$2.$3/$4-$5')
    : '';

  // Rodapé legal
  const legalText = buildLegalText({ cnpjData, config, cnpjFormatado, nome, farmaceutico, crf, alvara, afe, sac, telefone, whatsapp });

  // Seção de lojas (opcional)
  const lojasSection = hasLojas ? buildLojasSection(lojas) : '';

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <title>${nome}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com"/>
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin/>
  <link href="https://fonts.googleapis.com/css2?family=DM+Serif+Display:ital@0;1&family=DM+Sans:ital,opsz,wght@0,9..40,300;0,9..40,400;0,9..40,600;0,9..40,700&display=swap" rel="stylesheet"/>
  <style>
    :root {
      --brand-primary: ${primary};
      --brand-dark:    ${dark};
      --brand-accent:  ${accent};
      --brand-warm:    ${warm};
      --brand-red:     ${danger};
      --text-dark:  #111c14;
      --text-mid:   #3d5042;
      --text-light: #7a8f7e;
      --white:      #ffffff;
      --border:     #d8e8da;
      --font-display: 'DM Serif Display', Georgia, serif;
      --font-body:    'DM Sans', sans-serif;
      --radius-md: 14px;
      --radius-lg: 28px;
      --radius-xl: 48px;
      --shadow-card:  0 4px 24px rgba(0,0,0,.08);
      --shadow-hover: 0 8px 40px rgba(0,0,0,.15);
      --transition: .25s cubic-bezier(.4,0,.2,1);
    }
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html { scroll-behavior: smooth; }
    body { font-family: var(--font-body); background: var(--brand-warm); color: var(--text-dark); line-height: 1.6; overflow-x: hidden; }
    img { display: block; max-width: 100%; }
    a { text-decoration: none; color: inherit; }
    ul { list-style: none; }
    button { cursor: pointer; border: none; background: none; font: inherit; }
    .container { max-width: 1200px; margin: 0 auto; padding: 0 24px; }
    .section-title { font-family: var(--font-display); font-size: clamp(1.8rem, 3vw, 2.8rem); color: var(--brand-dark); line-height: 1.15; }
    .section-subtitle { font-size: .95rem; color: var(--text-light); font-weight: 300; margin-top: 6px; }
    .badge { display: inline-block; padding: 4px 14px; border-radius: 99px; font-size: .75rem; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; }
    .badge--green { background: var(--brand-primary); color: var(--white); }
    .badge--red   { background: var(--brand-red);     color: var(--white); }
    .btn { display: inline-flex; align-items: center; gap: 8px; padding: 13px 28px; border-radius: var(--radius-xl); font-weight: 600; font-size: .9rem; transition: all var(--transition); }
    .btn--primary { background: var(--brand-primary); color: var(--white); }
    .btn--primary:hover { background: var(--brand-dark); transform: translateY(-1px); box-shadow: var(--shadow-hover); }
    .btn--accent { background: var(--brand-accent); color: var(--brand-dark); }
    .btn--accent:hover { filter: brightness(1.08); transform: translateY(-1px); }
    .btn--outline { border: 2px solid var(--brand-primary); color: var(--brand-primary); }
    .btn--outline:hover { background: var(--brand-primary); color: var(--white); }
    .btn--whatsapp { background: #25D366; color: white; }
    .btn--whatsapp:hover { background: #1ebe5d; transform: translateY(-1px); }

    /* TOP BAR */
    .topbar { background: var(--brand-dark); color: rgba(255,255,255,.8); font-size: .78rem; padding: 7px 0; }
    .topbar__inner { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
    .topbar a { color: rgba(255,255,255,.85); transition: color var(--transition); }
    .topbar a:hover { color: var(--brand-accent); }
    .topbar__links { display: flex; gap: 20px; }
    .topbar__phone { color: var(--brand-accent) !important; font-weight: 700; }

    /* HEADER */
    .header { background: var(--white); border-bottom: 1px solid var(--border); position: sticky; top: 0; z-index: 100; box-shadow: 0 2px 16px rgba(0,0,0,.06); }
    .header__inner { display: grid; grid-template-columns: auto 1fr auto; align-items: center; gap: 24px; padding: 16px 24px; max-width: 1200px; margin: 0 auto; }
    .logo { display: flex; align-items: center; gap: 10px; font-family: var(--font-display); font-size: 1.4rem; color: var(--brand-primary); }
    .logo__icon { width: 44px; height: 44px; background: var(--brand-primary); border-radius: 10px; display: flex; align-items: center; justify-content: center; color: #fff; font-size: 1.2rem; flex-shrink: 0; }
    .logo__img { max-height: 44px; width: auto; object-fit: contain; }
    .logo span { color: var(--brand-dark); }
    .search-bar { display: flex; background: var(--brand-warm); border: 1.5px solid var(--border); border-radius: var(--radius-xl); overflow: hidden; transition: border-color var(--transition), box-shadow var(--transition); }
    .search-bar:focus-within { border-color: var(--brand-primary); box-shadow: 0 0 0 3px rgba(0,0,0,.06); }
    .search-bar input { flex: 1; border: none; background: transparent; padding: 11px 18px; font-size: .9rem; font-family: var(--font-body); outline: none; color: var(--text-dark); }
    .search-bar input::placeholder { color: var(--text-light); }
    .search-bar button { background: var(--brand-primary); color: #fff; padding: 0 20px; font-size: 1rem; transition: background var(--transition); }
    .search-bar button:hover { background: var(--brand-dark); }
    .header__cta { display: flex; align-items: center; gap: 12px; }

    /* NAV */
    .nav { background: var(--brand-primary); }
    .nav__inner { display: flex; align-items: center; gap: 2px; max-width: 1200px; margin: 0 auto; padding: 0 24px; overflow-x: auto; }
    .nav__item { position: relative; }
    .nav__link { display: flex; align-items: center; gap: 5px; padding: 13px 16px; font-size: .85rem; font-weight: 600; color: rgba(255,255,255,.9); transition: all var(--transition); white-space: nowrap; }
    .nav__link:hover { color: var(--brand-accent); background: rgba(255,255,255,.08); border-radius: 8px; }
    .nav__link.active { color: var(--brand-accent); }
    .nav__dropdown { position: absolute; top: 100%; left: 0; background: var(--white); border-radius: var(--radius-md); box-shadow: 0 12px 40px rgba(0,0,0,.15); min-width: 200px; padding: 8px 0; opacity: 0; visibility: hidden; transform: translateY(8px); transition: all var(--transition); z-index: 200; border: 1px solid var(--border); }
    .nav__item:hover .nav__dropdown { opacity: 1; visibility: visible; transform: translateY(0); }
    .nav__dropdown a { display: block; padding: 9px 18px; font-size: .85rem; color: var(--text-mid); transition: all var(--transition); }
    .nav__dropdown a:hover { background: var(--brand-warm); color: var(--brand-primary); padding-left: 24px; }

    /* HERO */
    .hero { background: linear-gradient(135deg, var(--brand-dark) 0%, var(--brand-primary) 100%); position: relative; overflow: hidden; min-height: 460px; display: flex; align-items: center; }
    .hero::before { content: ''; position: absolute; inset: 0; background: radial-gradient(ellipse 60% 80% at 80% 50%, rgba(255,255,255,.06) 0%, transparent 70%); }
    .hero__inner { display: grid; grid-template-columns: 1fr 1fr; gap: 48px; align-items: center; position: relative; z-index: 1; }
    .hero__tag { display: inline-flex; align-items: center; gap: 8px; background: rgba(255,255,255,.12); border: 1px solid rgba(255,255,255,.25); color: var(--brand-accent); padding: 6px 16px; border-radius: 99px; font-size: .78rem; font-weight: 600; margin-bottom: 20px; }
    .hero__title { font-family: var(--font-display); font-size: clamp(2rem, 4vw, 3.4rem); color: var(--white); line-height: 1.1; margin-bottom: 18px; }
    .hero__title em { font-style: italic; color: var(--brand-accent); }
    .hero__desc { color: rgba(255,255,255,.75); font-size: 1rem; font-weight: 300; margin-bottom: 32px; }
    .hero__actions { display: flex; gap: 14px; flex-wrap: wrap; }
    .hero__card { background: rgba(255,255,255,.1); backdrop-filter: blur(12px); border: 1px solid rgba(255,255,255,.2); border-radius: var(--radius-lg); padding: 32px; text-align: center; color: white; }
    .hero__card .big-number { font-family: var(--font-display); font-size: 3.5rem; color: var(--brand-accent); line-height: 1; }
    .hero__card p { font-size: .9rem; opacity: .85; margin-top: 6px; }
    .hero__card .mini-stats { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; margin-top: 22px; }
    .hero__card .stat { background: rgba(255,255,255,.08); border-radius: var(--radius-md); padding: 14px; }
    .hero__card .stat strong { display: block; font-family: var(--font-display); font-size: 1.3rem; color: var(--brand-accent); }
    .hero__card .stat span { font-size: .75rem; opacity: .75; }

    /* FEATURES */
    .features { background: var(--brand-dark); padding: 36px 0; }
    .features__grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 28px; }
    .feature-item { display: flex; gap: 14px; align-items: flex-start; }
    .feature-item__icon { font-size: 1.6rem; flex-shrink: 0; }
    .feature-item__title { font-size: .9rem; font-weight: 700; color: var(--brand-accent); margin-bottom: 3px; }
    .feature-item__desc { font-size: .8rem; color: rgba(255,255,255,.6); line-height: 1.5; }

    /* CATEGORIES */
    .categories { padding: 60px 0 44px; }
    .categories__header { display: flex; justify-content: space-between; align-items: flex-end; margin-bottom: 30px; }
    .categories__grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(130px, 1fr)); gap: 14px; }
    .cat-card { background: var(--white); border: 1.5px solid var(--border); border-radius: var(--radius-lg); padding: 22px 14px; text-align: center; cursor: pointer; transition: all var(--transition); }
    .cat-card:hover { border-color: var(--brand-primary); box-shadow: var(--shadow-hover); transform: translateY(-4px); }
    .cat-card__icon { width: 52px; height: 52px; border-radius: var(--radius-md); display: flex; align-items: center; justify-content: center; font-size: 1.5rem; margin: 0 auto 10px; }
    .cat-card__name { font-size: .82rem; font-weight: 600; color: var(--text-dark); }
    .cat-card__count { font-size: .72rem; color: var(--text-light); margin-top: 3px; }
    .cat--green .cat-card__icon { background: #e6f5ec; }
    .cat--blue  .cat-card__icon { background: #e6f0fb; }
    .cat--pink  .cat-card__icon { background: #fce6f0; }
    .cat--orange .cat-card__icon { background: #fdf0e6; }
    .cat--purple .cat-card__icon { background: #f0e6fb; }
    .cat--teal  .cat-card__icon { background: #e6f9f5; }
    .cat--yellow .cat-card__icon { background: #fbf5e6; }

    /* PROMO STRIP */
    .promo-strip { background: linear-gradient(90deg, var(--brand-red) 0%, #c0392b 100%); padding: 18px 0; overflow: hidden; }
    .promo-strip__inner { display: flex; gap: 48px; animation: marquee 22s linear infinite; white-space: nowrap; }
    @keyframes marquee { from { transform: translateX(0); } to { transform: translateX(-50%); } }
    .promo-strip__item { color: white; font-weight: 700; font-size: .88rem; letter-spacing: .04em; display: flex; align-items: center; gap: 12px; flex-shrink: 0; }
    .promo-strip__item::after { content: '•'; opacity: .5; }

    /* PRODUCTS */
    .products { padding: 52px 0; }
    .products__header { display: flex; justify-content: space-between; align-items: flex-end; margin-bottom: 28px; }
    .tabs { display: flex; gap: 8px; border-bottom: 2px solid var(--border); margin-bottom: 28px; }
    .tab { padding: 10px 18px; font-size: .85rem; font-weight: 600; color: var(--text-light); cursor: pointer; transition: all var(--transition); border-bottom: 2px solid transparent; margin-bottom: -2px; border-radius: 6px 6px 0 0; }
    .tab.active { color: var(--brand-primary); border-bottom-color: var(--brand-primary); }
    .tab:hover { color: var(--brand-primary); }
    .products__grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 18px; }
    .product-card { background: var(--white); border: 1.5px solid var(--border); border-radius: var(--radius-lg); overflow: hidden; transition: all var(--transition); position: relative; }
    .product-card:hover { box-shadow: var(--shadow-hover); transform: translateY(-4px); border-color: transparent; }
    .product-card__img { background: var(--brand-warm); height: 170px; display: flex; align-items: center; justify-content: center; font-size: 2.8rem; position: relative; }
    .product-card__badge { position: absolute; top: 12px; left: 12px; }
    .product-card__body { padding: 14px; }
    .product-card__brand { font-size: .7rem; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: var(--text-light); margin-bottom: 4px; }
    .product-card__name { font-size: .88rem; font-weight: 600; color: var(--text-dark); line-height: 1.35; margin-bottom: 10px; }
    .product-card__pricing { display: flex; align-items: baseline; gap: 8px; }
    .product-card__price { font-family: var(--font-display); font-size: 1.35rem; color: var(--brand-primary); }
    .product-card__old { font-size: .8rem; color: var(--text-light); text-decoration: line-through; }
    .product-card__footer { padding: 0 14px 14px; }
    .product-card .btn { width: 100%; justify-content: center; font-size: .85rem; padding: 10px; }

    /* SERVICES */
    .services { padding: 60px 0; background: linear-gradient(180deg, var(--white) 0%, var(--brand-warm) 100%); }
    .services__header { text-align: center; margin-bottom: 44px; }
    .services__grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 22px; }
    .service-card { background: var(--white); border: 1.5px solid var(--border); border-radius: var(--radius-lg); padding: 28px 22px; transition: all var(--transition); position: relative; overflow: hidden; }
    .service-card::before { content: ''; position: absolute; top: 0; left: 0; right: 0; height: 4px; background: var(--brand-primary); transform: scaleX(0); transition: transform var(--transition); }
    .service-card:hover::before { transform: scaleX(1); }
    .service-card:hover { box-shadow: var(--shadow-hover); transform: translateY(-4px); }
    .service-card__icon { width: 56px; height: 56px; background: linear-gradient(135deg, var(--brand-primary), var(--brand-dark)); border-radius: var(--radius-md); display: flex; align-items: center; justify-content: center; font-size: 1.5rem; margin-bottom: 18px; }
    .service-card__title { font-size: 1rem; font-weight: 700; color: var(--text-dark); margin-bottom: 7px; }
    .service-card__desc { font-size: .86rem; color: var(--text-light); line-height: 1.55; }

    /* LOJAS */
    .lojas-section { padding: 60px 0; background: var(--white); }
    .lojas-section__header { text-align: center; margin-bottom: 36px; }
    .lojas-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px,1fr)); gap: 18px; }
    .loja-card { border: 1.5px solid var(--border); border-radius: var(--radius-lg); padding: 22px; transition: all var(--transition); }
    .loja-card:hover { border-color: var(--brand-primary); box-shadow: var(--shadow-card); transform: translateY(-3px); }
    .loja-card__name { font-weight: 700; font-size: .95rem; color: var(--brand-dark); margin-bottom: 6px; }
    .loja-card__addr { font-size: .82rem; color: var(--text-light); margin-bottom: 4px; }
    .loja-card__hours { font-size: .8rem; color: var(--brand-primary); font-weight: 600; }

    /* CONTATO / WHATSAPP */
    .contact-section { padding: 60px 0; }
    .contact-card { background: linear-gradient(135deg, var(--brand-primary), var(--brand-dark)); border-radius: var(--radius-lg); padding: 48px; display: grid; grid-template-columns: 1fr 1fr; gap: 40px; align-items: center; }
    .contact-card h2 { font-family: var(--font-display); font-size: clamp(1.8rem,3vw,2.6rem); color: white; margin-bottom: 12px; }
    .contact-card p { color: rgba(255,255,255,.75); margin-bottom: 24px; }
    .contact-actions { display: flex; flex-wrap: wrap; gap: 12px; }
    .contact-info { display: flex; flex-direction: column; gap: 16px; }
    .contact-info-item { display: flex; gap: 12px; align-items: flex-start; color: rgba(255,255,255,.85); font-size: .9rem; }
    .contact-info-item strong { color: var(--brand-accent); font-size: .75rem; letter-spacing: .06em; text-transform: uppercase; display: block; margin-bottom: 2px; }

    /* NEWSLETTER */
    .newsletter { background: var(--brand-warm); padding: 52px 0; text-align: center; border-top: 1px solid var(--border); }
    .newsletter h2 { font-family: var(--font-display); font-size: clamp(1.6rem,3vw,2.2rem); color: var(--brand-dark); margin-bottom: 8px; }
    .newsletter p { color: var(--text-light); margin-bottom: 28px; }
    .newsletter__form { display: flex; gap: 12px; max-width: 460px; margin: 0 auto; }
    .newsletter__form input { flex: 1; border: 1.5px solid var(--border); border-radius: var(--radius-xl); padding: 12px 20px; font-size: .9rem; font-family: var(--font-body); outline: none; background: white; transition: all var(--transition); }
    .newsletter__form input:focus { border-color: var(--brand-primary); }

    /* FOOTER */
    .footer { background: #0a2e1a; color: rgba(255,255,255,.65); padding: 52px 0 0; }
    .footer__grid { display: grid; grid-template-columns: 2fr 1fr 1fr; gap: 40px; margin-bottom: 40px; }
    .footer__brand .logo { color: var(--brand-accent); margin-bottom: 14px; }
    .footer__brand .logo__icon { background: var(--brand-accent); color: var(--brand-dark); }
    .footer__tagline { font-size: .88rem; line-height: 1.6; margin-bottom: 18px; }
    .footer__social { display: flex; gap: 10px; }
    .social-btn { width: 36px; height: 36px; border-radius: 9px; background: rgba(255,255,255,.08); display: flex; align-items: center; justify-content: center; font-size: .95rem; cursor: pointer; transition: all var(--transition); }
    .social-btn:hover { background: var(--brand-primary); }
    .footer__col h4 { font-size: .82rem; font-weight: 700; color: white; letter-spacing: .04em; margin-bottom: 14px; text-transform: uppercase; }
    .footer__col ul li { margin-bottom: 9px; }
    .footer__col ul a { font-size: .83rem; color: rgba(255,255,255,.55); transition: color var(--transition); }
    .footer__col ul a:hover { color: var(--brand-accent); }
    .footer__legal { border-top: 1px solid rgba(255,255,255,.08); padding: 24px; max-width: 1200px; margin: 0 auto; }
    .footer__legal p { font-size: .72rem; color: rgba(255,255,255,.4); line-height: 1.7; text-align: justify; }
    .footer__bottom { border-top: 1px solid rgba(255,255,255,.08); padding: 18px 24px; max-width: 1200px; margin: 0 auto; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; }
    .footer__bottom p { font-size: .76rem; }
    .footer__payments { display: flex; gap: 6px; }
    .payment-icon { background: rgba(255,255,255,.1); border-radius: 5px; padding: 4px 9px; font-size: .68rem; font-weight: 700; color: rgba(255,255,255,.65); letter-spacing: .04em; }

    /* ANIMATIONS */
    @keyframes fadeInUp { from { opacity: 0; transform: translateY(24px); } to { opacity: 1; transform: translateY(0); } }
    .hero__content > * { animation: fadeInUp .7s both; }
    .hero__content > *:nth-child(1) { animation-delay: .1s; }
    .hero__content > *:nth-child(2) { animation-delay: .2s; }
    .hero__content > *:nth-child(3) { animation-delay: .3s; }
    .hero__content > *:nth-child(4) { animation-delay: .4s; }

    /* RESPONSIVE */
    @media (max-width: 768px) {
      .header__inner { grid-template-columns: auto 1fr; }
      .header__cta { display: none; }
      .hero__inner, .contact-card { grid-template-columns: 1fr; }
      .hero__visual { display: none; }
      .footer__grid { grid-template-columns: 1fr 1fr; }
      .newsletter__form { flex-direction: column; }
      .categories__header, .products__header { flex-direction: column; align-items: flex-start; gap: 10px; }
    }
    @media (max-width: 480px) {
      .footer__grid { grid-template-columns: 1fr; }
      .topbar__links { display: none; }
    }
  </style>
</head>
<body>

<!-- TOP BAR -->
<div class="topbar">
  <div class="container topbar__inner">
    <span>⏰ ${horario}</span>
    <div class="topbar__links">
      ${telefone ? `<a href="tel:${telefone.replace(/\D/g,'')}" class="topbar__phone">📞 ${telefone}</a>` : ''}
      ${email ? `<a href="mailto:${email}">${email}</a>` : ''}
      <a href="#servicos">Serviços</a>
      <a href="#lojas">Nossas Lojas</a>
    </div>
  </div>
</div>

<!-- HEADER -->
<header class="header">
  <div class="header__inner">
    <a href="/" class="logo">
      ${logoHtml || `<div class="logo__icon">✚</div>`}
      <span>${nome}</span>
    </a>
    <div class="search-bar">
      <input type="text" placeholder="Buscar medicamentos, vitaminas, cosméticos..."/>
      <button>🔍</button>
    </div>
    <div class="header__cta">
      ${whatsapp ? `<a href="https://wa.me/55${whatsapp.replace(/\D/g,'')}" target="_blank" class="btn btn--whatsapp">💬 WhatsApp</a>` : ''}
    </div>
  </div>
</header>

<!-- NAV -->
<nav class="nav">
  <div class="nav__inner">
    <div class="nav__item"><a href="#" class="nav__link active">🏠 Início</a></div>
    <div class="nav__item">
      <a href="#" class="nav__link">Medicamentos ▾</a>
      <div class="nav__dropdown">
        <a href="#">Genéricos</a><a href="#">Referências</a><a href="#">Similares</a><a href="#">Com Receita</a>
      </div>
    </div>
    <div class="nav__item">
      <a href="#" class="nav__link">Vitaminas & Suplementos ▾</a>
      <div class="nav__dropdown">
        <a href="#">Vitaminas</a><a href="#">Minerais</a><a href="#">Proteínas</a><a href="#">Ômega 3</a>
      </div>
    </div>
    <div class="nav__item">
      <a href="#" class="nav__link">Beleza & Cuidados ▾</a>
      <div class="nav__dropdown">
        <a href="#">Skincare</a><a href="#">Cabelos</a><a href="#">Maquiagem</a><a href="#">Perfumes</a>
      </div>
    </div>
    <div class="nav__item"><a href="#" class="nav__link">Bebê & Mamãe</a></div>
    <div class="nav__item"><a href="#servicos" class="nav__link">Serviços</a></div>
    ${hasLojas ? `<div class="nav__item"><a href="#lojas" class="nav__link">Nossas Lojas</a></div>` : ''}
    <div class="nav__item"><a href="#" class="nav__link" style="color:var(--brand-accent)">🔥 Promoções</a></div>
  </div>
</nav>

<!-- HERO -->
<section class="hero">
  <div class="container hero__inner">
    <div class="hero__content">
      <div class="hero__tag">✨ Cuidando de você com qualidade</div>
      <h1 class="hero__title">${slogan.includes('—') ? slogan.replace('—', '<br><em>') + '</em>' : slogan}</h1>
      <p class="hero__desc">Medicamentos, cosméticos, suplementos e serviços farmacêuticos com atendimento especializado perto de você.</p>
      <div class="hero__actions">
        ${whatsapp ? `<a href="https://wa.me/55${whatsapp.replace(/\D/g,'')}" target="_blank" class="btn btn--whatsapp">💬 Fale pelo WhatsApp</a>` : ''}
        <a href="#servicos" class="btn btn--outline" style="color:white;border-color:rgba(255,255,255,.4)">Ver Serviços</a>
      </div>
    </div>
    <div class="hero__visual">
      <div class="hero__card">
        <div class="big-number">✚</div>
        <p style="margin-top:8px;font-size:1rem;font-weight:600;">${nome}</p>
        <div class="mini-stats">
          <div class="stat"><strong>100%</strong><span>Qualidade</span></div>
          <div class="stat"><strong>24h</strong><span>Atendimento</span></div>
          <div class="stat"><strong>+5mil</strong><span>Produtos</span></div>
          <div class="stat"><strong>✔</strong><span>Regulamentado</span></div>
        </div>
      </div>
    </div>
  </div>
</section>

<!-- FEATURES -->
<section class="features">
  <div class="container features__grid">
    <div class="feature-item"><div class="feature-item__icon">🚚</div><div><div class="feature-item__title">Entrega Rápida</div><div class="feature-item__desc">Entrega em até 24h para sua região</div></div></div>
    <div class="feature-item"><div class="feature-item__icon">💊</div><div><div class="feature-item__title">Farmacêutico Online</div><div class="feature-item__desc">Orientação profissional a qualquer hora</div></div></div>
    <div class="feature-item"><div class="feature-item__icon">🔒</div><div><div class="feature-item__title">Compra Segura</div><div class="feature-item__desc">Ambiente certificado e seguro</div></div></div>
    <div class="feature-item"><div class="feature-item__icon">🩺</div><div><div class="feature-item__title">Serviços na Loja</div><div class="feature-item__desc">Aferição de pressão, glicemia e muito mais</div></div></div>
  </div>
</section>

<!-- CATEGORIES -->
<section class="categories">
  <div class="container">
    <div class="categories__header">
      <div><h2 class="section-title">Navegue por Categoria</h2><p class="section-subtitle">Encontre tudo que precisa em um só lugar</p></div>
      <a href="#" class="btn btn--outline">Ver todas</a>
    </div>
    <div class="categories__grid">
      <div class="cat-card cat--green"><div class="cat-card__icon">💊</div><div class="cat-card__name">Medicamentos</div><div class="cat-card__count">+2.400 itens</div></div>
      <div class="cat-card cat--blue"><div class="cat-card__icon">🧴</div><div class="cat-card__name">Skincare</div><div class="cat-card__count">+380 itens</div></div>
      <div class="cat-card cat--pink"><div class="cat-card__icon">💄</div><div class="cat-card__name">Maquiagem</div><div class="cat-card__count">+210 itens</div></div>
      <div class="cat-card cat--orange"><div class="cat-card__icon">🌿</div><div class="cat-card__name">Suplementos</div><div class="cat-card__count">+540 itens</div></div>
      <div class="cat-card cat--purple"><div class="cat-card__icon">🍼</div><div class="cat-card__name">Bebê & Mamãe</div><div class="cat-card__count">+170 itens</div></div>
      <div class="cat-card cat--teal"><div class="cat-card__icon">🦷</div><div class="cat-card__name">Saúde Bucal</div><div class="cat-card__count">+130 itens</div></div>
      <div class="cat-card cat--yellow"><div class="cat-card__icon">🩺</div><div class="cat-card__name">Equipamentos</div><div class="cat-card__count">+60 itens</div></div>
    </div>
  </div>
</section>

<!-- PROMO STRIP -->
<div class="promo-strip">
  <div class="promo-strip__inner">
    <div class="promo-strip__item">🔥 ATÉ 50% OFF em Vitaminas</div>
    <div class="promo-strip__item">💊 Genéricos com DESCONTO ESPECIAL</div>
    <div class="promo-strip__item">🚚 Consulte condições de entrega</div>
    <div class="promo-strip__item">💳 Parcelamento em até 10x sem juros</div>
    <div class="promo-strip__item">🎁 Brinde nas compras acima de R$ 200</div>
    <div class="promo-strip__item">🔥 ATÉ 50% OFF em Vitaminas</div>
    <div class="promo-strip__item">💊 Genéricos com DESCONTO ESPECIAL</div>
    <div class="promo-strip__item">🚚 Consulte condições de entrega</div>
    <div class="promo-strip__item">💳 Parcelamento em até 10x sem juros</div>
    <div class="promo-strip__item">🎁 Brinde nas compras acima de R$ 200</div>
  </div>
</div>

<!-- PRODUCTS -->
<section class="products">
  <div class="container">
    <div class="products__header">
      <div><h2 class="section-title">Produtos em Destaque</h2><p class="section-subtitle">Os mais procurados pelos nossos clientes</p></div>
      <a href="#" class="btn btn--outline">Ver todos</a>
    </div>
    <div class="tabs">
      <button class="tab active">Mais Vendidos</button>
      <button class="tab">Promoções</button>
      <button class="tab">Novidades</button>
      <button class="tab">Genéricos</button>
    </div>
    <div class="products__grid">
      <div class="product-card"><div class="product-card__img">💊<div class="product-card__badge"><span class="badge badge--red">-30%</span></div></div><div class="product-card__body"><div class="product-card__brand">EMS</div><div class="product-card__name">Dipirona Sódica 500mg 20 comprimidos</div><div class="product-card__pricing"><span class="product-card__price">R$ 8,90</span><span class="product-card__old">R$ 12,70</span></div></div><div class="product-card__footer"><a href="#" class="btn btn--primary">Ver Produto</a></div></div>
      <div class="product-card"><div class="product-card__img">🌿<div class="product-card__badge"><span class="badge badge--green">NOVO</span></div></div><div class="product-card__body"><div class="product-card__brand">Vitafor</div><div class="product-card__name">Ômega 3 TG 1000mg 120 cápsulas</div><div class="product-card__pricing"><span class="product-card__price">R$ 89,90</span><span class="product-card__old">R$ 119,90</span></div></div><div class="product-card__footer"><a href="#" class="btn btn--primary">Ver Produto</a></div></div>
      <div class="product-card"><div class="product-card__img">🧴</div><div class="product-card__body"><div class="product-card__brand">La Roche-Posay</div><div class="product-card__name">Anthelios Airlicium FPS 60 40g</div><div class="product-card__pricing"><span class="product-card__price">R$ 84,99</span></div></div><div class="product-card__footer"><a href="#" class="btn btn--primary">Ver Produto</a></div></div>
      <div class="product-card"><div class="product-card__img">💉<div class="product-card__badge"><span class="badge badge--red">-25%</span></div></div><div class="product-card__body"><div class="product-card__brand">Biolab</div><div class="product-card__name">Vitamina D3 2000 UI 60 cápsulas</div><div class="product-card__pricing"><span class="product-card__price">R$ 32,90</span><span class="product-card__old">R$ 43,90</span></div></div><div class="product-card__footer"><a href="#" class="btn btn--primary">Ver Produto</a></div></div>
    </div>
  </div>
</section>

<!-- SERVICES -->
<section class="services" id="servicos">
  <div class="container">
    <div class="services__header">
      <span class="badge badge--green" style="margin-bottom:12px;">Serviços Gratuitos</span>
      <h2 class="section-title">Cuidamos de você na loja</h2>
      <p class="section-subtitle">Serviços de saúde disponíveis em nossas unidades</p>
    </div>
    <div class="services__grid">
      <div class="service-card"><div class="service-card__icon">🩺</div><div class="service-card__title">Aferição de Pressão</div><div class="service-card__desc">Monitoramento da pressão arterial com equipamento calibrado e resultado imediato.</div></div>
      <div class="service-card"><div class="service-card__icon">🩸</div><div class="service-card__title">Teste de Glicemia</div><div class="service-card__desc">Verificação rápida dos níveis de glicose no sangue. Resultado em segundos.</div></div>
      <div class="service-card"><div class="service-card__icon">💉</div><div class="service-card__title">Aplicação de Injeção</div><div class="service-card__desc">Aplicação segura de injeções intramusculares por farmacêutico habilitado.</div></div>
      <div class="service-card"><div class="service-card__icon">🫁</div><div class="service-card__title">Inalação</div><div class="service-card__desc">Tratamento inalatório com equipamentos modernos e higienizados a cada uso.</div></div>
      <div class="service-card"><div class="service-card__icon">🧑‍⚕️</div><div class="service-card__title">Assistência Farmacêutica</div><div class="service-card__desc">Orientação especializada para uso correto de medicamentos.</div></div>
      <div class="service-card"><div class="service-card__icon">📦</div><div class="service-card__title">Retire na Loja</div><div class="service-card__desc">Compre online e retire em minutos em qualquer uma de nossas unidades.</div></div>
    </div>
  </div>
</section>

${lojasSection}

<!-- CONTACT -->
<section class="contact-section">
  <div class="container">
    <div class="contact-card">
      <div>
        <h2>Fale com a gente</h2>
        <p>Atendimento especializado por farmacêuticos. Tire suas dúvidas sobre medicamentos e serviços.</p>
        <div class="contact-actions">
          ${whatsapp ? `<a href="https://wa.me/55${whatsapp.replace(/\D/g,'')}" target="_blank" class="btn btn--whatsapp">💬 WhatsApp</a>` : ''}
          ${email ? `<a href="mailto:${email}" class="btn btn--accent">✉️ E-mail</a>` : ''}
          ${telefone ? `<a href="tel:${telefone.replace(/\D/g,'')}" class="btn btn--outline" style="border-color:rgba(255,255,255,.4);color:white;">📞 ${telefone}</a>` : ''}
        </div>
      </div>
      <div class="contact-info">
        ${cnpjData.endereco_completo ? `<div class="contact-info-item"><span>📍</span><div><strong>Endereço</strong>${cnpjData.endereco_completo}</div></div>` : ''}
        ${horario ? `<div class="contact-info-item"><span>⏰</span><div><strong>Horário</strong>${horario}</div></div>` : ''}
        ${sac ? `<div class="contact-info-item"><span>📧</span><div><strong>SAC</strong>${sac}</div></div>` : ''}
      </div>
    </div>
  </div>
</section>

<!-- NEWSLETTER -->
<section class="newsletter">
  <div class="container">
    <h2>Receba ofertas exclusivas</h2>
    <p>Cadastre-se e fique por dentro das novidades e promoções</p>
    <div class="newsletter__form">
      <input type="email" placeholder="Seu melhor e-mail"/>
      <a href="#" class="btn btn--primary">Cadastrar</a>
    </div>
  </div>
</section>

<!-- FOOTER -->
<footer class="footer">
  <div class="container">
    <div class="footer__grid">
      <div class="footer__brand">
        <a href="/" class="logo">
          ${logoHtml || `<div class="logo__icon">✚</div>`}
          <span>${nome}</span>
        </a>
        <p class="footer__tagline">${slogan}</p>
        <div class="footer__social">
          <div class="social-btn">📘</div>
          <div class="social-btn">📸</div>
          <div class="social-btn">▶️</div>
          <div class="social-btn">💬</div>
        </div>
      </div>
      <div class="footer__col">
        <h4>Institucional</h4>
        <ul>
          <li><a href="#">Quem Somos</a></li>
          <li><a href="#">Trabalhe Conosco</a></li>
          <li><a href="#">Blog de Saúde</a></li>
          <li><a href="#">Política de Privacidade</a></li>
        </ul>
      </div>
      <div class="footer__col">
        <h4>Atendimento</h4>
        <ul>
          <li><a href="#">Fale Conosco</a></li>
          <li><a href="#">FAQ</a></li>
          <li><a href="#">Trocas e Devoluções</a></li>
          ${hasLojas ? `<li><a href="#lojas">Nossas Lojas</a></li>` : ''}
        </ul>
      </div>
    </div>
  </div>

  <div class="footer__legal">
    <p>${legalText}</p>
  </div>

  <div class="footer__bottom">
    <p>© ${new Date().getFullYear()} ${cnpjData.razao_social || nome}${cnpjFormatado ? ` | CNPJ: ${cnpjFormatado}` : ''}</p>
    <div class="footer__payments">
      <div class="payment-icon">VISA</div>
      <div class="payment-icon">MASTER</div>
      <div class="payment-icon">PIX</div>
      <div class="payment-icon">BOLETO</div>
    </div>
  </div>
</footer>

<script>
  document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', function() {
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      this.classList.add('active');
    });
  });
</script>
</body>
</html>`;
}

function buildLojasSection(lojas) {
  if (!lojas || lojas.length === 0) return '';
  const cards = lojas.map(l => `
    <div class="loja-card">
      <div class="loja-card__name">📍 ${l.nome || ''}</div>
      ${l.endereco ? `<div class="loja-card__addr">${l.endereco}</div>` : ''}
      ${l.horario ? `<div class="loja-card__hours">⏰ ${l.horario}</div>` : ''}
      ${l.telefone ? `<div class="loja-card__addr">📞 ${l.telefone}</div>` : ''}
    </div>`).join('');
  return `
<section class="lojas-section" id="lojas">
  <div class="container">
    <div class="lojas-section__header">
      <h2 class="section-title">Nossas Lojas</h2>
      <p class="section-subtitle">Encontre a unidade mais próxima de você</p>
    </div>
    <div class="lojas-grid">${cards}</div>
  </div>
</section>`;
}

function buildLegalText({ cnpjData, config, cnpjFormatado, nome, farmaceutico, crf, alvara, afe, sac, telefone, whatsapp }) {
  const razao = cnpjData.razao_social || nome;
  const end = cnpjData.endereco_completo || '';

  let text = `${razao}${nome && nome !== razao ? ` | ${nome}` : ''}`;
  if (cnpjFormatado) text += ` | CNPJ: ${cnpjFormatado}`;
  if (end) text += ` | ${end}`;
  if (farmaceutico) text += ` | Farmacêutico Responsável: ${farmaceutico}`;
  if (crf) text += ` | CRF: ${crf}`;
  if (alvara) text += ` | Alvará Sanitário: ${alvara}`;
  if (afe) text += ` | AFE: ${afe}`;
  text += `. As informações contidas neste site não devem ser usadas para automedicação e não substituem, em hipótese alguma, a medicação prescrita pelo profissional da área médica. Somente o médico está em condições de diagnosticar qualquer problema de saúde e prescrever o tratamento adequado. Ao persistirem os sintomas, o médico deverá ser consultado. São medicamentos, seu uso pode trazer riscos. Procure o médico e o farmacêutico. Leia a bula.`;
  if (sac || telefone || whatsapp) {
    text += ` Qualquer dúvida sobre prescrição médica e produtos divulgados em nosso site, oriente-se gratuitamente com nosso farmacêutico`;
    if (sac) text += ` através do SAC: ${sac}`;
    if (telefone) text += `, pelo tel.: ${telefone}`;
    if (whatsapp) text += ` ou pelo WhatsApp: ${whatsapp}`;
    text += `.`;
  }
  text += ` Os medicamentos sob prescrição médica só serão dispensados mediante a apresentação da receita médica. Medicamentos Controlados pela Portaria 344/98 e Antimicrobianos (Antibióticos) não são vendidos via Internet. As fotos contidas neste site são meramente ilustrativas. Os preços, promoções e condições de pagamento são exclusivos para compras efetuadas pela internet. Preços e disponibilidade sujeitos a alterações.`;
  return text;
}


// ─────────────────────────────────────────────
// CLOUDFLARE — token e account fixos (LPPharma)
// ─────────────────────────────────────────────
const CF_TOKEN   = process.env.CF_TOKEN   || '';   // Bearer token da conta LPPharma no Cloudflare
const CF_ACCOUNT = process.env.CF_ACCOUNT || '';   // Account ID da conta LPPharma

// ─────────────────────────────────────────────
// ROTA: Verificar se domínio já está no Cloudflare
// ─────────────────────────────────────────────
app.get('/api/dns/check/:domain', async (req, res) => {
  const domain = req.params.domain.trim().toLowerCase();
  if (!CF_TOKEN) return res.status(503).json({ error: 'Cloudflare não configurado no servidor.' });

  try {
    const r = await axios.get('https://api.cloudflare.com/client/v4/zones', {
      headers: { Authorization: `Bearer ${CF_TOKEN}` },
      params: { name: domain, per_page: 1 }
    });
    const zone = r.data.result?.[0];
    if (zone) {
      return res.json({ exists: true, zone_id: zone.id, status: zone.status, nameservers: zone.name_servers });
    }
    return res.json({ exists: false });
  } catch (err) {
    res.status(500).json({ error: err.response?.data?.errors?.[0]?.message || err.message });
  }
});

// ─────────────────────────────────────────────
// ROTA: Adicionar domínio ao Cloudflare (LPPharma)
// Retorna os nameservers que o cliente precisa apontar
// ─────────────────────────────────────────────
app.post('/api/dns/add-zone', async (req, res) => {
  const { domain } = req.body;
  const cleanDomain = (domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '');
  if (!cleanDomain) return res.status(400).json({ error: 'Domínio inválido.' });
  if (!CF_TOKEN || !CF_ACCOUNT) return res.status(503).json({ error: 'Cloudflare não configurado no servidor.' });

  try {
    // Cria a zona no Cloudflare
    const r = await axios.post('https://api.cloudflare.com/client/v4/zones', {
      name: cleanDomain,
      account: { id: CF_ACCOUNT },
      jump_start: false
    }, { headers: { Authorization: `Bearer ${CF_TOKEN}`, 'Content-Type': 'application/json' } });

    const zone = r.data.result;
    return res.json({
      success: true,
      zone_id: zone.id,
      nameservers: zone.name_servers,
      domain: cleanDomain
    });
  } catch (err) {
    const msg = err.response?.data?.errors?.[0]?.message || err.message;
    // Se já existe, busca a zona
    if (msg.includes('already exists')) {
      try {
        const existing = await axios.get('https://api.cloudflare.com/client/v4/zones', {
          headers: { Authorization: `Bearer ${CF_TOKEN}` },
          params: { name: cleanDomain }
        });
        const zone = existing.data.result?.[0];
        if (zone) return res.json({ success: true, zone_id: zone.id, nameservers: zone.name_servers, domain: cleanDomain, already_existed: true });
      } catch {}
    }
    res.status(500).json({ error: msg });
  }
});

// ─────────────────────────────────────────────
// ROTA: Configurar registros DNS no Cloudflare
// Chamada após o cliente apontar os nameservers
// ─────────────────────────────────────────────
app.post('/api/dns/configure', async (req, res) => {
  const { zone_id, netlifySubdomain, domain } = req.body;
  if (!zone_id || !netlifySubdomain) return res.status(400).json({ error: 'zone_id e netlifySubdomain são obrigatórios.' });
  if (!CF_TOKEN) return res.status(503).json({ error: 'Cloudflare não configurado.' });

  const cname = `${netlifySubdomain}.netlify.app`;
  const aRecords = ['75.2.60.5', '99.83.190.102'];
  const headers = { Authorization: `Bearer ${CF_TOKEN}`, 'Content-Type': 'application/json' };
  const base = `https://api.cloudflare.com/client/v4/zones/${zone_id}/dns_records`;

  try {
    // Remove registros conflitantes
    const existing = await axios.get(base, { headers, params: { per_page: 100 } });
    for (const rec of existing.data.result || []) {
      if (['A', 'CNAME', 'AAAA'].includes(rec.type) && ['@', '', domain, 'www'].includes(rec.name.replace('.' + domain, ''))) {
        await axios.delete(`${base}/${rec.id}`, { headers }).catch(() => {});
      }
    }

    // CNAME www -> netlify
    await axios.post(base, { type: 'CNAME', name: 'www', content: cname, ttl: 1, proxied: false }, { headers });

    // A records para raiz
    for (const ip of aRecords) {
      await axios.post(base, { type: 'A', name: '@', content: ip, ttl: 1, proxied: false }, { headers });
    }

    // Verifica status da zona
    const zoneInfo = await axios.get(`https://api.cloudflare.com/client/v4/zones/${zone_id}`, { headers });
    const status = zoneInfo.data.result?.status;

    res.json({ success: true, records_created: 3, zone_status: status, cname, a_records: aRecords });
  } catch (err) {
    res.status(500).json({ error: err.response?.data?.errors?.[0]?.message || err.message });
  }
});

// ─────────────────────────────────────────────
// ROTA: DNS legado (compatibilidade) — mantido
// ─────────────────────────────────────────────
app.post('/api/dns', async (req, res) => {
  const { domain, netlifySubdomain } = req.body;

  if (!domain || !netlifySubdomain) {
    return res.status(400).json({ error: 'domain e netlifySubdomain são obrigatórios.' });
  }

  const cname = `${netlifySubdomain}.netlify.app`;
  const aRecords = ['75.2.60.5', '99.83.190.102'];
  const cleanDomain = domain.replace(/^https?:\/\//, '').replace(/\/$/, '').trim();

  try {
    switch (provider) {

      // ── CLOUDFLARE ────────────────────────────────────────────
      case 'cloudflare': {
        const { apiToken, zoneId } = credentials;
        if (!apiToken || !zoneId) throw new Error('Cloudflare requer apiToken e zoneId.');

        const headers = { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' };
        const base = `https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records`;

        // Delete existing conflicting records
        const existing = await axios.get(base, { headers, params: { per_page: 100 } });
        for (const rec of existing.data.result || []) {
          if (['@', '', cleanDomain, 'www'].includes(rec.name.replace('.' + cleanDomain, '')) &&
              ['A', 'CNAME'].includes(rec.type)) {
            await axios.delete(`${base}/${rec.id}`, { headers }).catch(() => {});
          }
        }

        // Add CNAME www
        await axios.post(base, { type: 'CNAME', name: 'www', content: cname, ttl: 3600, proxied: false }, { headers });

        // Add A records for root
        for (const ip of aRecords) {
          await axios.post(base, { type: 'A', name: '@', content: ip, ttl: 3600, proxied: false }, { headers });
        }

        return res.json({ success: true, provider: 'Cloudflare', domain: cleanDomain, records_created: 3 });
      }

      // ── REGISTRO.BR ───────────────────────────────────────────
      case 'registro.br': {
        const { apiToken } = credentials;
        if (!apiToken) throw new Error('Registro.br requer apiToken.');

        const headers = { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' };
        const base = `https://api.registro.br/v2/domains/${cleanDomain}/dns`;

        // Add CNAME www
        await axios.post(base, { type: 'CNAME', owner: 'www', answer: cname + '.', ttl: 3600 }, { headers });

        // Add A records
        for (const ip of aRecords) {
          await axios.post(base, { type: 'A', owner: '@', answer: ip, ttl: 3600 }, { headers });
        }

        return res.json({ success: true, provider: 'Registro.br', domain: cleanDomain, records_created: 3 });
      }

      // ── HOSTINGER ─────────────────────────────────────────────
      case 'hostinger': {
        const { apiToken } = credentials;
        if (!apiToken) throw new Error('Hostinger requer apiToken.');

        const headers = { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' };

        // Get domain ID
        const domainsRes = await axios.get('https://api.hostinger.com/v1/dns/zones', { headers });
        const zone = (domainsRes.data.data || []).find(z => z.domain === cleanDomain);
        if (!zone) throw new Error(`Domínio ${cleanDomain} não encontrado na conta Hostinger.`);

        const base = `https://api.hostinger.com/v1/dns/zones/${zone.id}/records`;

        // CNAME www
        await axios.post(base, { type: 'CNAME', name: 'www', content: cname + '.', ttl: 3600 }, { headers });

        // A records
        for (const ip of aRecords) {
          await axios.post(base, { type: 'A', name: '@', content: ip, ttl: 3600 }, { headers });
        }

        return res.json({ success: true, provider: 'Hostinger', domain: cleanDomain, records_created: 3 });
      }

      // ── GODADDY ───────────────────────────────────────────────
      case 'godaddy': {
        const { apiKey, apiSecret } = credentials;
        if (!apiKey || !apiSecret) throw new Error('GoDaddy requer apiKey e apiSecret.');

        const headers = { Authorization: `sso-key ${apiKey}:${apiSecret}`, 'Content-Type': 'application/json' };
        const base = `https://api.godaddy.com/v1/domains/${cleanDomain}/records`;

        // GoDaddy uses PATCH to upsert
        const records = [
          { type: 'CNAME', name: 'www', data: cname, ttl: 3600 },
          ...aRecords.map(ip => ({ type: 'A', name: '@', data: ip, ttl: 3600 }))
        ];

        await axios.patch(base, records, { headers });

        return res.json({ success: true, provider: 'GoDaddy', domain: cleanDomain, records_created: records.length });
      }

      // ── HOSTGATOR ─────────────────────────────────────────────
      // HostGator não tem API pública — retorna instruções manuais
      case 'hostgator': {
        return res.json({
          success: false,
          provider: 'HostGator',
          manual: true,
          message: 'HostGator não possui API pública de DNS. Configure manualmente no painel cPanel.',
          instructions: {
            step1: 'Acesse seu painel HostGator (cPanel)',
            step2: 'Clique em "Zone Editor" ou "Editor de Zona DNS"',
            step3: `Adicione um registro CNAME: Nome = www, Destino = ${cname}`,
            step4: `Adicione um registro A: Nome = @ (raiz), Endereço = 75.2.60.5`,
            step5: `Adicione um registro A: Nome = @ (raiz), Endereço = 99.83.190.102`,
            step6: 'Aguarde até 48h para propagação'
          }
        });
      }

      // ── LOCAWEB ───────────────────────────────────────────────
      // Locaweb não tem API pública de DNS
      case 'locaweb': {
        return res.json({
          success: false,
          provider: 'Locaweb',
          manual: true,
          message: 'Locaweb não possui API pública de DNS. Configure manualmente no painel.',
          instructions: {
            step1: 'Acesse o painel Locaweb (painel.locaweb.com.br)',
            step2: 'Vá em "Domínios" > selecione o domínio > "Configurações de DNS"',
            step3: `Adicione CNAME: www -> ${cname}`,
            step4: `Adicione A: @ -> 75.2.60.5`,
            step5: `Adicione A: @ -> 99.83.190.102`,
            step6: 'Salve e aguarde até 48h'
          }
        });
      }

      // ── UOL HOST ──────────────────────────────────────────────
      // UOL não tem API pública de DNS
      case 'uol': {
        return res.json({
          success: false,
          provider: 'UOL Host',
          manual: true,
          message: 'UOL Host não possui API pública de DNS. Configure manualmente.',
          instructions: {
            step1: 'Acesse o painel UOL Host',
            step2: 'Vá em "Domínios" > "Gerenciar DNS"',
            step3: `Registro CNAME: www -> ${cname}`,
            step4: `Registro A: @ -> 75.2.60.5 e 99.83.190.102`,
            step5: 'Aguarde propagação (até 48h)'
          }
        });
      }

      default:
        return res.status(400).json({ error: `Provedor "${provider}" não suportado.` });
    }
  } catch (err) {
    const msg = err.response?.data?.message || err.response?.data?.errors?.[0]?.message || err.message;
    res.status(500).json({ error: 'Erro ao configurar DNS: ' + msg, provider });
  }
});

// ─────────────────────────────────────────────
app.get('/api/health', (req, res) => res.json({ status: 'ok', service: 'farma-builder-api' }));

app.listen(PORT, () => console.log(`✅ Farma Builder API rodando na porta ${PORT}`));
