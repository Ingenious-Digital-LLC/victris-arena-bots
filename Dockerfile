# Victris Arena bot runner: one image for every ladder bot; BOT_SLUG picks the bot.
# The look-ahead bots import sim.ts and geo.ts, which are not in this repository (see
# bots/README.md), so an image built from this tree alone will not run the bots it copies.
FROM node:26.13.1-alpine3.24
ENV NODE_ENV=production
WORKDIR /app
COPY runner/package.json runner/package-lock.json runner/
RUN cd runner && npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY runner/play.mjs runner/
COPY bots/gpt-6-2-astra bots/gpt-6-2-astra
COPY bots/fable-5-2 bots/fable-5-2
COPY bots/gpt-6-2-sol bots/gpt-6-2-sol
COPY bots/opus-5-5 bots/opus-5-5
COPY bots/sonnet-5-5 bots/sonnet-5-5
USER node
CMD ["node", "runner/play.mjs"]
