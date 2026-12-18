# Start Tributos | Protótipo local

Catálogo de códigos de barras para a conveniência em Boa Vista (RR), com preços sugeridos internos e consulta de regras fiscais revisadas por operação.

## Decisões

- Separar produto (nome, GTIN como texto, unidade, NCM, fonte), preço sugerido (centavos, município, data e fonte) e regra fiscal versionada (regime, contexto, vigência, evidência e estado de revisão).
- Simples Nacional, Lucro Real e Lucro Presumido aparecem comparáveis. No protótipo, exigir contexto de data, UFs, tipo de operação, finalidade, perfil do destinatário e origem da mercadoria. Casos ausentes, conflitantes ou incompletos não sugerem códigos.
- Dados de exemplo explicitamente fictícios. Sem emissão, apuração, enquadramento automático, coleta de dados de clientes, publicação, login ou integração com Start Loja. O preço sugerido não é preço de mercado validado.
- Opções: planilha para descobrir a fonte, protótipo web local para testar o fluxo, ou app multiempresa online. Implementar protótipo web local, sem dependências, sem credenciais e sem armazenar informações reais, antes de qualquer infraestrutura.
- Catálogo real depende de planilha ou feed autorizado. Se a base vier de fonte oficial de classificações, isso não significa que forneça preços, marcas ou regras por GTIN.

## Plano de implementação

1. Fixar os contratos e cenários mínimos abaixo em testes Node.
2. Montar o catálogo pesquisável, cadastro local e importação CSV com prévia e rejeições; montar comparação dos três regimes com estado pendente e fontes.
3. Reexecutar testes, verificar app no localhost e registar as limitações explícitas.

## Contrato inicial

- Tudo ES modules, sem dependências. `catalogo.mjs`: funções `normalizarGtin(texto)` (retorna string ou null; valida comprimento e dígito verificador), `buscarProdutos(produtos, consulta)` (nome sem acentos, GTIN ou NCM), `consultarRegra(regras, contexto)` (objeto com `status` entre `incompleto`, `pendente`, `conflito`, `revisado`; devolve regra fiscal apenas no último).
- Contexto obrigatório: `produtoId, regime, data, ufOrigem, ufDestino, operacao, finalidade, perfilDestinatario, origemMercadoria`. Regra usa os mesmos campos, exceto `data` substituída por `inicio, fim` (fim opcional), mais `status: "revisado"`, `fonte` URL HTTPS, `tributos`. Nunca usar correspondência aproximada ou regra genérica para completar campo.
- Servidor `server.mjs` só em 127.0.0.1, porta 4310 por padrão. Sirva apenas os arquivos públicos esperados, utilizando allowlist. Persistência local do catálogo e preço no navegador (deixar explícito). Use DOM seguro, sem script externo, sem dados enviados a servidores.
- Importação CSV com GTIN como texto, preservando zero à esquerda; mostrar registros válidos e inválidos antes de importar, não sobrescrever GTIN existente silenciosamente. Produtos fictícios e preço opcional; nenhuma regra fiscal real sem revisão.
- Referências iniciais: [NCM Receita/Classif](https://www.gov.br/receitafederal/pt-br/assuntos/aduana-e-comercio-exterior/classificacao-fiscal-de-mercadorias/download-ncm-nomenclatura-comum-do-mercosul), [CEST CONFAZ](https://www.confaz.fazenda.gov.br/legislacao/convenios/2018/CV142_18), [IBS/CBS SVRS](https://dfe-portal.svrs.rs.gov.br/Cff/Noticias/2981).

## Próxima etapa: montar a base real

| O que carregar | Fonte inicial | O que a fonte não resolve |
| --- | --- | --- |
| Nome comercial, GTIN, marca e embalagem | Planilha de cadastro próprio ou fornecedor autorizado; avaliar [GS1 Brasil](https://portalapi.gs1br.org/pageApiProvider) se houver licença | Não usar a lista NCM como catálogo de marcas e embalagens. |
| NCM e descrições oficiais | [Receita Federal / Classif](https://www.gov.br/receitafederal/pt-br/assuntos/aduana-e-comercio-exterior/classificacao-fiscal-de-mercadorias/download-ncm-nomenclatura-comum-do-mercosul) | O enquadramento de cada produto precisa ser revisado. |
| CEST, PIS/Cofins, IBS/CBS | [Anexos do CONFAZ](https://www.confaz.fazenda.gov.br/legislacao/convenios/2018/CV142_18), [referências do SPED](https://www.gov.br/sped/pt-br/assuntos/escrituracoes-digitais/efd-contribuicoes/tabelas-de-codigos/tabelas-utilizadas-na-apuracao-das-contribuicoes-para-o-pis-pasep-e-da-cofins) e [tabelas SVRS](https://dfe-portal.svrs.rs.gov.br/Cff/Noticias/2981) | Uma tabela de códigos não confirma a regra para a operação nem a aplicação de ST em determinada UF. |
| Preço sugerido | Observações autorizadas por produto/embalagem, município, data e fonte. [SEPLAN/RR](https://seplan.rr.gov.br/cestabasica/) pode dar referência de categoria para itens pesquisados. | Média de item genérico não é cotação de um GTIN, marca ou loja. Se não houver evidência, deixar sem referência. |

Ordem sugerida: receber um lote autorizado de produtos, validar identificadores e unidades, revisar as primeiras regras com responsável fiscal e registrar fonte, período, cenário e histórico de alterações antes de disponibilizar qualquer regra. Depois do piloto, migrar a base para banco com backup, versionamento, trilha de alterações e controle de acesso. Nenhuma das fontes é buscada automaticamente nesta versão.
