# Créditos das imagens — Plantão Bioquímico

Todas as imagens têm legenda visível em português (órgão/tema, com esquerda/direita quando é comparação) + crédito discreto na própria página. Diagramas estrangeiros seriam redesenhados com rótulos traduzidos; o único diagrama rotulado da página, o néfron, já está em português. Nenhuma figura foi recortada de livro para o site.

## Ilustrações geradas por IA (sem rótulos na imagem; legenda na página)
- `pancreas-ilhota.webp` — pâncreas + ilhota de Langerhans (cap. 1 Glicídios), **redesenhado em código em 2026-12-23** a pedido de Miguel: vista frontal com cabeça abraçada pela curva em C do duodeno (direita do paciente, à esquerda de quem olha), corpo/cauda para o baço (esquerda do paciente); ilhota com células β (insulina) no centro, α (glucagon) na periferia e δ (somatostatina) esparsas, rotuladas em português. Substituiu a ilustração gerada anterior, que estava espelhada e sem identificação α/β.
- `arteria-aterosclerose.webp` — artéria saudável (esquerda) × placa aterosclerótica (direita) (cap. 2 Lipídios)
- `figado-vesicula.webp` — fígado (lobos direito/esquerdo), vesícula biliar e estruturas do hilo hepático sem rótulo de cada vaso/ducto (cap. 4 Fígado)
- `tireoide-adrenal.webp` — tireoide/traqueia (esquerda) e adrenal sobre o rim (direita), sem separação córtex/medula no desenho (cap. 5 Hormônios)

## Fotos reais (Pexels, uso gratuito)
- `tubos-laboratorio.webp` — Polina Tankilevitch, https://www.pexels.com/photo/test-tubes-in-laboratory-3735770/ (cap. 3 Enzimas; removida a repetição na aba Casos para não saturar — o hero já mostra tubos)
- Hero da tela inicial: `../../assets/capas/bioquimica.webp` — Tara Winstead / Pexels (ver créditos das capas), com legenda e crédito na tela inicial

## Diagrama de fonte livre
- `nefron-adh.webp` — "Nefron-urina-pt_br.svg", Michał Komorniczak, Wikimedia Commons, CC BY-SA: https://commons.wikimedia.org/wiki/File:Nefron-urina-pt_br.svg (cap. 6 Renal/ADH). Convertido para WebP, sem alteração de conteúdo; rótulos já em português. Na página, clique amplia o diagrama. Legenda corrigida: números = concentração aproximada do líquido tubular por segmento (não só da urina) e ADH/aldosterona no túbulo distal final e ducto coletor.

## Gráficos desenhados em código (SVG próprio, sem arquivo de imagem, com título/eixos/legenda na página)
- Curva de densitometria + bandas do gel no simulador de eletroforese: frações da albumina (ânodo +) à gama (cátodo −), valores em g/dL dos perfis normal/cirrose/nefrótica do próprio site; altura do pico ajustada pela largura para a área sob o pico acompanhar a fração (a ponte β-γ larga não vira pico gigante).
- Diagrama ácido-base (Davenport simplificado) na gasometria: eixos pH arterial × HCO₃⁻ (mmol/L), caixa de VR do texto (pH 7,35–7,45; HCO₃⁻ 22–26 mmol/L) e curvas de PaCO₂ constante (20/35/45/60 mmHg, todas rotuladas) calculadas por Henderson–Hasselbalch (HCO₃⁻ = 0,03 × PaCO₂ × 10^(pH−6,1)).

## Conferência nos livros do Drive (2026-12-23, sem recorte de figuras)
Fontes: Bioquímica Ilustrada (Harvey/Ferrier, 5ª ed.), Princípios de Bioquímica de Lehninger (6ª ed.) e Manual de Bioquímica com Correlações Clínicas (Devlin, 6ª ed.), baixados para `~/workspace/livros-cache/` só para conferência.
- Ilhota: Harvey cap. 23 — insulina das células β e glucagon das células α das ilhotas de Langerhans (1–2% das células pancreáticas), incrustadas no pâncreas exócrino. Os livros não trazem a anatomia cabeça/cauda × duodeno nem a distribuição de cores α/β da ilustração.
- Placa: Harvey cap. 18 e Devlin correlação 18.3 — LDL oxidada/modificada captada por macrófagos subendoteliais gera células espumosas; a placa estreita o vaso. Compatível com a ilustração esquemática.
- Fígado/vesícula: Harvey cap. 18 — bile sintetizada no fígado, armazenada na vesícula biliar. Os livros não validam lobos/hilo da ilustração.
- Tireoide/adrenal: Harvey cap. 18 — cortisol, aldosterona e andrógenos são sintetizados no córtex adrenal (o desenho não separa córtex/medula, ressalvado na legenda). Os livros não validam a anatomia tireoide/traqueia da ilustração.
- Néfron/ADH: Lehninger cap. 11 e Devlin correlação 12.4/cap. 23 — vasopressina/ADH mobiliza aquaporina-2 e aumenta a reabsorção de água no ducto coletor (Devlin: rim distal); aquaporinas têm localização específica por segmento. Os livros não trazem os números de concentração por segmento do diagrama.
- Eletroforese sérica: Harvey cap. 1 — em pH acima do pI as proteínas plasmáticas têm carga negativa e migram para o eletrodo positivo; padrões de mobilidade indicam doenças. Nenhum dos três livros traz os valores das frações (normal/cirrose ponte β-γ/nefrótica α2) usados no simulador — são os valores já existentes no site, a confirmar com fonte de bioquímica clínica/laboratório.
- Gasometria: Lehninger cap. 2 — pH plasmático 7,35–7,45, HCO₃⁻ plasmático ~24 mmol/L e pKa aparente 6,1 na equação de Henderson–Hasselbalch, compatíveis com o VR e as curvas do site; o PaCO₂ citado no livro (4,6–6,7 kPa ≈ 35–50 mmHg) é mais amplo que o VR arterial do site (35–45 mmHg), mantido.
