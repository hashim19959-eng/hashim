FROM node:20-alpine
WORKDIR /app
COPY package.json ./
COPY ["ملف الخادم الجديد (3).js", "server.js"]
ENV PORT=8080 DATA_FILE=/data/data.json
EXPOSE 8080
CMD ["node", "server.js"]
