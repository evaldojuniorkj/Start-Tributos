// Especificação OpenAPI 3.1 gerada dinamicamente para a API pública Start Tributos (IBS/CBS + IS).

export function gerarOpenApi(baseUrl = 'https://tributos.startxsistemas.com.br') {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Start Tributos API — IBS, CBS e Imposto Seletivo (LC 214/2025)',
      version: '1.0.0',
      description:
        'API gratuita de consulta e auditoria tributária de produtos por GTIN/EAN ou NCM no novo padrão da Reforma Tributária (IBS/CBS + Imposto Seletivo).\n\n' +
        '**Faixas de acesso gratuito:**\n' +
        '- **Anônimo (sem chave):** `POST /v1/consultar` e `GET /v1/tabelas/classtrib` até **30 req/min por IP**.\n' +
        '- **Chave gratuita de sistema (`st_live_...`):** libera `POST /v1/consultar-lote` (até 200 itens/chamada) e limite maior (**180 req/min por conta**, criada em `/conta`) via header `X-API-Key` ou `Authorization: Bearer`.\n' +
        '- **Regras de segurança:** nenhum enquadramento é marcado `liberadoParaEmissao: true` sem validação humana (`status: "revisado"`).',
    },
    servers: [{ url: baseUrl }],
    components: {
      securitySchemes: {
        ApiKeyHeader: {
          type: 'apiKey',
          in: 'header',
          name: 'X-API-Key',
          description: 'Chave gratuita de sistema no formato `st_live_...` (opcional em `/v1/consultar`, obrigatória em `/v1/consultar-lote`).',
        },
        BearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'Aceita `Bearer st_live_...` (consulta/lote) ou `Bearer <START_TRIBUTOS_ADMIN_KEY>` (gestão e revisão fiscal).',
        },
      },
      schemas: {
        ConsultaRequest: {
          type: 'object',
          properties: {
            gtin: { type: 'string', example: '7894900010015', description: 'Código de barras EAN/GTIN (8 a 14 dígitos). Opcional se `ncm` for enviado.' },
            ncm: { type: 'string', example: '22021000', description: 'NCM de 8 dígitos para consulta genérica quando não há GTIN.' },
            regime: {
              type: 'string',
              enum: ['simples_nacional', 'simples_regular', 'lucro_presumido', 'lucro_real'],
              default: 'simples_nacional',
            },
            uf: { type: 'string', example: 'RR', default: 'RR' },
            data: { type: 'string', format: 'date', example: '2026-12-18' },
            caixa: { type: 'string', enum: ['maiuscula', 'titulo', 'minuscula'], default: 'maiuscula' },
          },
        },
        LoteRequest: {
          type: 'object',
          required: ['itens'],
          properties: {
            filial: {
              type: 'object',
              properties: {
                uf: { type: 'string', example: 'RR' },
                regime: { type: 'string', enum: ['simples_nacional', 'simples_regular', 'lucro_presumido', 'lucro_real'], example: 'simples_nacional' },
              },
            },
            data: { type: 'string', format: 'date', example: '2026-12-18' },
            opcoesNome: {
              type: 'object',
              properties: {
                caixa: { type: 'string', enum: ['maiuscula', 'titulo', 'minuscula'], default: 'maiuscula' },
                semAcento: { type: 'boolean', default: true },
              },
            },
            itens: {
              type: 'array',
              maxItems: 200,
              items: {
                type: 'object',
                properties: {
                  produtoId: { type: 'string', example: 'p1' },
                  gtin: { type: 'string', example: '7894900010015' },
                  ncm: { type: 'string', example: '22021000' },
                  ncmAtual: { type: 'string', example: '22021000' },
                  descricaoAtual: { type: 'string', example: 'REFRI COCA COLA LT 350ML' },
                },
              },
            },
          },
        },
        Erro: {
          type: 'object',
          properties: {
            erro: { type: 'string' },
          },
        },
      },
    },
    paths: {
      '/health': {
        get: {
          summary: 'Status da API e versão das tabelas oficiais',
          responses: { '200': { description: 'Serviço saudável e contadores públicos do catálogo.' } },
        },
      },
      '/v1/consultar': {
        post: {
          summary: 'Consulta tributação IBS/CBS + IS e nomenclatura padronizada de 1 produto (GTIN ou NCM)',
          security: [{}, { ApiKeyHeader: [] }, { BearerAuth: [] }],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ConsultaRequest' } } },
          },
          responses: {
            '200': { description: 'Enquadramento encontrado (ou prévia de triagem com `liberadoParaEmissao: false`).' },
            '400': { description: 'GTIN ou NCM inválido/ausente.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Erro' } } } },
            '404': { description: 'GTIN não cadastrado (entra automaticamente na fila de curadoria).' },
            '429': { description: 'Limite de requisições por minuto atingido (veja `Retry-After`).' },
          },
        },
      },
      '/v1/consultar-lote': {
        post: {
          summary: 'Auditoria em lote (até 200 itens) comparando cadastro atual x base oficial',
          security: [{ ApiKeyHeader: [] }, { BearerAuth: [] }],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/LoteRequest' } } },
          },
          responses: {
            '200': { description: 'Resumo e divergências célula a célula por item.' },
            '400': { description: 'Lote inválido ou acima de 200 itens.' },
            '401': { description: 'Chave de API (`X-API-Key: st_live_...`) obrigatória para consulta em lote.' },
            '429': { description: 'Limite da chave excedido.' },
          },
        },
      },
      '/v1/tabelas/classtrib': {
        get: {
          summary: 'Consulta a tabela oficial de CST / cClassTrib IBS/CBS (Receita Federal)',
          security: [{}, { ApiKeyHeader: [] }, { BearerAuth: [] }],
          parameters: [
            { name: 'cst', in: 'query', schema: { type: 'string' }, description: 'Filtra por CST de 3 dígitos (ex.: 000, 200, 620).' },
            { name: 'q', in: 'query', schema: { type: 'string' }, description: 'Busca textual na descrição ou código.' },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 50, maximum: 200 } },
          ],
          responses: { '200': { description: 'Lista de classificações tributárias oficiais.' } },
        },
      },
    },
  };
}
