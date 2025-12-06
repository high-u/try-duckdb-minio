# README

## Parquet の Row Group

はい、Parquet には Row Group という概念があります。

Row Group とは

- Parquet ファイル内の行のグループ
- ファイルは複数の Row Group に分割される
- 各 Row Group 内で、データはカラム単位で保存される

Parquet ファイル
├── Row Group 1 (例：100万行)
│   ├── Column A
│   ├── Column B
│   └── Column C
├── Row Group 2
│   ├── Column A
│   ├── Column B
│   └── Column C
└── ...

DuckDB での Row Group の扱い

並列処理の単位

- DuckDB は Row Group 単位で並列処理
- 1 Row Group = 1スレッドで処理
- ファイルに1つの巨大な Row Group しかない → 1スレッドでしか処理できない

デフォルトサイズ

- DuckDB のデフォルト：122,880 行/Row Group
- 推奨サイズ：100K〜1M 行

最適な設定

- CPU スレッド数以上の Row Group があると良い
- 例：10スレッドのマシン → 10個以上の Row Group

トレードオフ

| Row Group サイズ | メリット          | デメリット        |
|---------------|---------------|--------------|
| 大きい           | 圧縮率向上         | メモリ使用量増加     |
| 小さい           | 述語プッシュダウンが細かい | メタデータオーバーヘッド |

設定方法

COPY tasks TO 's3://mybucket/tasks.parquet'
(FORMAT PARQUET, ROW_GROUP_SIZE 100000);

現在の実装への影響

現在のタスクアプリでは、データ量が少ないため Row Group
サイズはあまり重要ではありませんが、大量データを扱う場合は調整が必要です。

Sources:

- [https://duckdb.org/docs/stable/data/parquet/tips](https://duckdb.org/docs/stable/data/parquet/tips)
- [https://duckdb.org/docs/stable/data/parquet/overview](https://duckdb.org/docs/stable/data/parquet/overview)
- [https://duckdb.org/2021/06/25/querying-parquet](https://duckdb.org/2021/06/25/querying-parquet)

## 調査結果：全件読み書きでも Row Group は重要

あなたの疑問は正しい視点ですが、実は全件読み書きでも Row Group サイズは影響があります。

理由：並列処理

DuckDB は全件を読み書きする際も、内部的には Row Group 単位で並列処理します：

読み込み時：
CREATE TABLE tasks AS SELECT * FROM 's3://mybucket/tasks.parquet';

- 複数 Row Group → 複数スレッドで並列読み込み → 速い
- 1 Row Group → シングルスレッドで読み込み → 遅い

書き込み時：
COPY tasks TO 's3://mybucket/tasks.parquet';

- 複数 Row Group → 複数スレッドで並列書き込み → 速い
- 1 Row Group → シングルスレッドで書き込み → 遅い

パフォーマンスへの影響

Row Group サイズが小さすぎると：

- 5,000行未満：5-10倍遅い
- 5,000-20,000行：1.5-2.5倍遅い
- 100,000行以上：約10%の差

ただし、データ量次第

少量データ（タスクアプリのような場合）：

- 数千〜数万行なら、1 Row Group でも問題なし
- 並列化のオーバーヘッドの方が大きい可能性

大量データ（数十万行以上）：

- 複数 Row Group で並列処理の恩恵が大きい
- 推奨：100K-1M 行/Row Group

結論

全件読み書きでも、データ量が多ければ複数 Row Group が有利です。ただし、現在のタスクアプリのような少量データなら、1 Row Group
  でも全く問題ありません。

Sources:

- [https://duckdb.org/docs/stable/data/parquet/tips](https://duckdb.org/docs/stable/data/parquet/tips)
- [https://github.com/duckdb/duckdb/pull/7375](https://duckdb.org/docs/stable/data/parquet/tips)
