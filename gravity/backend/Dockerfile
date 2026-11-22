FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY backend/server.js ./backend/server.js
# Том с результатами наследует владельца этой папки, иначе пользователь node не смог бы в него писать.
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3000
CMD ["node", "backend/server.js"]
