# Política inicial de pontuação

O modelo atual atribui até 100 pontos:
- Histórico de preço: 35
- Comparação de concorrentes: 25
- Qualidade/reputação: 20
- Promoção/frete: 10
- Demanda: 10

Filtros eliminatórios:
- rating >= 4.5
- reviewCount >= 20
- preço atual e média histórica de 90 dias disponíveis

Limite de qualificação: 75 pontos.

A pontuação é uma primeira heurística, não aprendizado de máquina. Ela deve ser calibrada com dados reais, qualidade dos campos retornados pelas APIs e resultados de conversão. O histórico de preço precisa ser coletado continuamente; não se deve tratar preço anunciado como preço histórico comprovado.