# -*- coding: utf-8 -*-
"""Count BAAI/bge-reranker-v2-m3 query-document tokens with its SentencePiece model."""
import json
import os
import sys
import urllib.request

import sentencepiece as spm

MODEL_ID = "BAAI/bge-reranker-v2-m3"
MODEL_URL = "https://huggingface.co/BAAI/bge-reranker-v2-m3/resolve/main/sentencepiece.bpe.model"
MIRROR_URL = "https://hf-mirror.com/BAAI/bge-reranker-v2-m3/resolve/main/sentencepiece.bpe.model"
CLS_ID = 0
SEP_ID = 2
UNK_ID = 3
FAIRSEQ_OFFSET = 1


def model_path():
    cache = os.path.join(os.environ.get("TEMP") or os.environ.get("TMP") or ".", "hqh-bge-reranker-v2-m3")
    os.makedirs(cache, exist_ok=True)
    dest = os.path.join(cache, "sentencepiece.bpe.model")
    if os.path.exists(dest) and os.path.getsize(dest) > 1000000:
        return dest
    last = None
    for url in (MODEL_URL, MIRROR_URL):
        try:
            urllib.request.urlretrieve(url, dest)
            return dest
        except Exception as error:
            last = error
    raise RuntimeError("无法下载 BGE SentencePiece 模型：{}".format(last))


def piece_id(processor, piece):
    spm_id = processor.piece_to_id(piece)
    if processor.is_unknown(spm_id):
        return UNK_ID
    return spm_id + FAIRSEQ_OFFSET


def encode_text(processor, text):
    return [piece_id(processor, piece) for piece in processor.encode_as_pieces(text)]


def encode_pair(processor, query, document):
    return [CLS_ID] + encode_text(processor, query) + [SEP_ID] + encode_text(processor, document) + [SEP_ID]


def main():
    processor = spm.SentencePieceProcessor()
    processor.load(model_path())
    # Node 写入的是 UTF-8。Windows 上的 Python 默认可能按 GBK 解码标准输入，
    # 中文会变成孤立代理项，SentencePiece 随后报 TypeError: not a string。
    rows = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    counted = []
    longest = None
    for row in rows:
        item = {
            "query_id": row["query_id"],
            "video_id": row["video_id"],
            "tokens": len(encode_pair(processor, row["query"], row["document"])),
        }
        counted.append(item)
        if longest is None or item["tokens"] > longest["tokens"]:
            longest = item
    json.dump(
        {
            "tokenizer": MODEL_ID,
            "tokenizer_class": "XLMRobertaSentencePiece",
            "model_max_length": 8194,
            "vocab_size": processor.get_piece_size() + FAIRSEQ_OFFSET,
            "pairs": len(counted),
            "max_tokens": longest["tokens"] if longest else 0,
            "max_pair": longest,
            "counts": counted,
        },
        sys.stdout,
        ensure_ascii=False,
    )


if __name__ == "__main__":
    main()
