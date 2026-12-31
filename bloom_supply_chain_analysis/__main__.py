from . import MODULE, VERSION, Record, analyze
from .runtime import serve

if __name__ == "__main__":
    serve(Record, analyze, MODULE, VERSION)
