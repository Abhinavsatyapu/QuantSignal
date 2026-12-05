# QuantSignal Terminal — ChatGPT version, password-protected
FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY server.js zone.js store.js books.js books-math.js dte-cap.js dte-run.js terrain.js terrain-math.js flow.js tree.js keyless.js planner-chain.js pg-ssl.js portal-live.js portal-math.js lastgood.js news-feeds.js ./
COPY oms ./oms
COPY strategies ./strategies
COPY data/box ./data/box
COPY data/pullback ./data/pullback
COPY site ./site
EXPOSE 10000
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
