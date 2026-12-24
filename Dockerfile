FROM node:26.15.1-trixie-slim AS usda
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip
WORKDIR /download
RUN curl -fsSL -o sr.zip https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_sr_legacy_food_csv_2018-04.zip \
  && curl -fsSL -o foundation.zip https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_foundation_food_csv_2026-04-30.zip \
  && printf '%s  %s\n' \
    b80817294b8850530aaedf2e515c02593b1824f763a0ff356e5c2081643e6fd0 sr.zip \
    70457ee9d9342f43bda2010318c85f04210c689fdeb9cd2da4c513b0e8dbc655 foundation.zip \
    | sha256sum -c - \
  && mkdir /usda \
  && unzip -j sr.zip '*/food.csv' '*/food_nutrient.csv' '*/food_portion.csv' '*/measure_unit.csv' -d /usda/sr \
  && unzip -j foundation.zip '*/food.csv' '*/food_nutrient.csv' '*/food_portion.csv' '*/measure_unit.csv' '*/foundation_food.csv' -d /usda/foundation

FROM node:26.15.1-trixie-slim AS web
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM node:26.15.1-trixie-slim
ENV NODE_ENV=production
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server/src ./src
COPY db/migrations /app/db/migrations
COPY --from=usda /usda /app/usda
COPY --from=web /app/web/dist /app/web/dist
USER node
EXPOSE 8080
CMD ["sh", "-c", "node src/migrate.ts && exec node src/index.ts"]
