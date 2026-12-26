import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = {
    hasError: false,
    message: '',
  };

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      message: error.message || 'Ocurrió un error inesperado.',
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('App ErrorBoundary:', error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-black text-white flex items-center justify-center p-[25px]">
          <div className="eisenhower-card max-w-lg w-full p-[30px] space-y-[20px]">
            <h1 className="text-[28px] font-bold text-[#E5172B]">Algo salió mal</h1>
            <p className="text-[16px] text-white">
              Ocurrió un problema al mostrar esta pantalla. Puedes recargar la aplicación para continuar.
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="eisenhower-btn px-[20px] py-[10px]"
            >
              Recargar aplicación
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
