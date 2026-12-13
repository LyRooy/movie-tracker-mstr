import hashlib
import os
import pickle
import threading
import time
from pathlib import Path
import pandas as pd
from surprise import SVD
from sklearn.feature_extraction.text import TfidfVectorizer


class RecommendationModelManager:
    
    def __init__(self, models_dir=None):
        self._cf_lock = threading.RLock()
        self._cb_lock = threading.RLock()
        self.cf_model = None
        self.cf_data_signature = None
        self.tfidf_matrix = None
        self.movie_indices = None
        self.movie_id_map = None # Błyskawiczne mapowanie ID bez odpytywania bazy
        self.cb_data_signature = None

        self.models_dir = Path(models_dir) if models_dir is not None else Path(__file__).resolve().parent.parent / "models"
        self.models_dir.mkdir(parents=True, exist_ok=True)
        self.cf_model_path = self.models_dir / "cf_model.pkl"
        self.cb_model_path = self.models_dir / "cb_model.pkl"
        self.load_cf_model()
        self.load_cb_model()

    def _atomic_write_pickle(self, path: Path, payload: dict, label: str) -> bool:
        """Zapisuje słownik z modelem atomowo do pliku .pkl (poprzez plik tymczasowy)."""
        self.models_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = path.with_suffix(".pkl.tmp")
        try:
            with open(tmp_path, "wb") as f:
                pickle.dump(payload, f, protocol=pickle.HIGHEST_PROTOCOL)
            os.replace(tmp_path, path)
            print(f"Zapisano {label} na dysku: {path.name}.")
            return True
        except Exception as e:
            if tmp_path.exists():
                try:
                    tmp_path.unlink()
                except OSError:
                    pass
            print(f"Błąd zapisu {label} na dysk: {e}")
            return False

    def _read_pickle(self, path: Path, label: str):
        """Wczytuje słownik z modelem z pliku .pkl; w razie błędu zwraca None."""
        if not path.exists():
            return None
        try:
            with open(path, "rb") as f:
                payload = pickle.load(f)
            if not isinstance(payload, dict):
                raise ValueError(f"Nieprawidłowy format pliku {label}.")
            return payload
        except Exception as e:
            print(f"Błąd odczytu {label} z dysku ({path.name}): {e}")
            return None

    def save_cf_model(self, trainset=None) -> bool:
        """Zapisuje globalny model CF i sygnaturę danych atomowo na dysk."""
        with self._cf_lock:
            if self.cf_model is None:
                return False
            payload = {
                "model": self.cf_model,
                "data_signature": self.cf_data_signature,
                "saved_at": time.time(),
                "n_users": getattr(trainset, "n_users", None),
                "n_items": getattr(trainset, "n_items", None),
                "n_ratings": getattr(trainset, "n_ratings", None),
            }
            return self._atomic_write_pickle(self.cf_model_path, payload, "model CF")

    def load_cf_model(self) -> bool:
        """Wczytuje globalny model CF z dysku przy starcie aplikacji."""
        with self._cf_lock:
            payload = self._read_pickle(self.cf_model_path, "modelu CF")
            if payload is None or payload.get("model") is None:
                if self.cf_model_path.exists():
                    self.cf_model = None
                    self.cf_data_signature = None
                return False

            self.cf_model = payload["model"]
            self.cf_data_signature = payload.get("data_signature")

            stats_parts = []
            if payload.get("n_users") is not None:
                stats_parts.append(f"{payload['n_users']} użytkowników")
            if payload.get("n_items") is not None:
                stats_parts.append(f"{payload['n_items']} filmów")
            if payload.get("n_ratings") is not None:
                stats_parts.append(f"{payload['n_ratings']} ocen")
            stats_suffix = f" ({', '.join(stats_parts)})" if stats_parts else ""

            print(f"Wczytano model CF z dysku: {self.cf_model_path}{stats_suffix}.")
            return True

    def save_cb_model(self) -> bool:
        """Zapisuje globalną macierz TF-IDF oraz mapowania ID atomowo na dysk."""
        with self._cb_lock:
            if self.tfidf_matrix is None or self.movie_indices is None or self.movie_id_map is None:
                return False
            payload = {
                "tfidf_matrix": self.tfidf_matrix,
                "movie_indices": self.movie_indices,
                "movie_id_map": self.movie_id_map,
                "data_signature": self.cb_data_signature,
                "saved_at": time.time(),
            }
            return self._atomic_write_pickle(self.cb_model_path, payload, "model CB (TF-IDF)")

    def load_cb_model(self) -> bool:
        """Wczytuje globalną macierz TF-IDF z dysku przy starcie aplikacji."""
        with self._cb_lock:
            payload = self._read_pickle(self.cb_model_path, "modelu CB (TF-IDF)")
            if (
                payload is None
                or payload.get("tfidf_matrix") is None
                or payload.get("movie_indices") is None
                or payload.get("movie_id_map") is None
            ):
                if self.cb_model_path.exists():
                    self.tfidf_matrix = None
                    self.movie_indices = None
                    self.movie_id_map = None
                    self.cb_data_signature = None
                return False

            self.tfidf_matrix = payload["tfidf_matrix"]
            self.movie_indices = payload["movie_indices"]
            self.movie_id_map = payload["movie_id_map"]
            self.cb_data_signature = payload.get("data_signature")

            shape = getattr(self.tfidf_matrix, "shape", None)
            shape_suffix = f" ({shape[0]} filmów x {shape[1]} wymiarów)" if shape and len(shape) >= 2 else ""

            print(f"Wczytano model CB z dysku: {self.cb_model_path}{shape_suffix}.")
            return True

    @staticmethod
    def compute_cf_signature(ratings_df) -> str:
        """Zwraca deterministyczny skrót SHA-256 zbioru (user_id, movie_id, rating) do wykrywania zmian."""
        if ratings_df is None or ratings_df.empty:
            return hashlib.sha256(b"").hexdigest()
        sorted_df = ratings_df.sort_values(by=["user_id", "movie_id"])
        serialized = ";".join(
            f"{int(u)}:{int(m)}:{float(r):.4f}"
            for u, m, r in zip(sorted_df["user_id"], sorted_df["movie_id"], sorted_df["rating"])
        )
        return hashlib.sha256(serialized.encode("utf-8")).hexdigest()

    def build_collaborative_filtering_model(self, trainset, user_id=None, data_signature=None) -> bool:
        dataset_info = f"{trainset.n_users} użytkowników, {trainset.n_items} filmów, {trainset.n_ratings} ocen"
        with self._cf_lock:
            try:
                svd = SVD(n_factors=100, n_epochs=20, random_state=42)
                svd.fit(trainset)
                self.cf_model = svd
                self.cf_data_signature = data_signature
                self.save_cf_model(trainset=trainset)
                print(f"Globalny model CF (SVD) zbudowany poprawnie: {dataset_info}.")
                return True
            except Exception as e:
                print(f"Błąd budowania modelu CF: {e}")
                return False

    def build_content_based_model(self, movies_df, user_id=None, data_signature=None) -> bool:
        with self._cb_lock:
            try:
                print("Budowanie macierzy rzadkiej TF-IDF dla Content-Based...")

                combined_features = (
                    movies_df['genres'] + " " +
                    movies_df['genres'] + " " +
                    movies_df['director'] + " " +
                    movies_df['cast_members'] + " " +
                    movies_df['overview']
                ).fillna('')

                tfidf = TfidfVectorizer(stop_words='english')
                tfidf_matrix = tfidf.fit_transform(combined_features)
                movie_indices = pd.Series(movies_df.index, index=movies_df['id']).drop_duplicates()
                movie_id_map = movies_df['id'].values

                self.tfidf_matrix = tfidf_matrix
                self.movie_indices = movie_indices
                self.movie_id_map = movie_id_map
                self.cb_data_signature = data_signature
                self.save_cb_model()

                print("Model CB (TF-IDF) zbudowany poprawnie.")
                return True

            except Exception as e:
                print(f"Błąd budowania modelu CB: {e}")
                return False
